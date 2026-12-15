import crypto from "node:crypto";
import { db, get, all, run, identity, locked, onTransactionEnd } from "./store.mjs";
import { canonical, sha256, iso, redactSecrets } from "./util.mjs";
import { prepareLedgerMirror, appendWalRecord, readWalRecords } from "./nvme.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS ledger(
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  payloadHash TEXT NOT NULL,
  payload TEXT NOT NULL,
  prev TEXT NOT NULL,
  hash TEXT NOT NULL,
  signature TEXT NOT NULL
);`);

const zero = "0".repeat(64);
const cleanPayload = (payload) => {
  const redacted = redactSecrets(payload);
  if (redacted === "[credential withheld]") return { withheld: true };
  return payload;
};
const unsignedHash = (row) => sha256(canonical(row));

function signEntry(row) {
  return crypto
    .sign(null, Buffer.from(canonical(row)), identity.privateKeyPem)
    .toString("base64");
}

// Mirror records written inside the transaction that is open right now. If
// that transaction is rolled back, the rows they describe never existed, so
// each record is voided at once. (If the system stops before it can do that,
// reconcileMirror finds the one record at the next boot.)
let pendingMirrors = [];
onTransactionEnd({
  commit: () => { pendingMirrors = []; },
  rollback: () => {
    const orphans = pendingMirrors;
    pendingMirrors = [];
    for (const orphan of orphans) {
      appendWalRecord("logical-ledger-void", "kernel", { schema: VOID_SCHEMA, ...orphan, reason: "the transaction that wrote this row was rolled back" });
    }
  },
});

export function append(kind, actor, payload = {}) {
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(kind)) throw Error("Invalid ledger kind");
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(actor)) throw Error("Invalid ledger actor");
  const safePayload = cleanPayload(payload);
  const payloadText = canonical(safePayload ?? {});
  if (Buffer.byteLength(payloadText) > 64 * 1024) throw Error("Ledger payload too large");
  // One append at a time across every system sharing this home: the home's
  // write lock covers reading the tip, writing the mirror record and writing
  // the row. A caller already inside a transaction holds that lock already.
  return locked(() => {
    const prev = get("SELECT hash FROM ledger ORDER BY seq DESC LIMIT 1")?.hash || zero;
    const seq = (get("SELECT max(seq) n FROM ledger")?.n || 0) + 1;
    const unsigned = {
      seq,
      at: iso(),
      kind,
      actor,
      payloadHash: sha256(payloadText),
      payload: payloadText,
      prev,
    };
    const hash = unsignedHash(unsigned);
    const signature = signEntry({ ...unsigned, hash });
    const entry = { ...unsigned, payload: safePayload, hash, signature };
    // Whether the mirror has room is settled before anything is written. Then
    // the mirror record, then the row. If the row cannot be written, or the
    // transaction is later rolled back, the mirror record is voided.
    const mirror = prepareLedgerMirror(entry);
    const receipt = mirror.commit();
    pendingMirrors.push({ walSeq: receipt.seq, logicalSeq: seq, logicalHash: hash });
    run(
      "INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)",
      seq,
      unsigned.at,
      kind,
      actor,
      unsigned.payloadHash,
      payloadText,
      prev,
      hash,
      signature,
    );
    return entry;
  });
}

const MIRROR_SCHEMA = "agentic-os.logical-ledger-mirror/1";
const VOID_SCHEMA = "agentic-os.logical-ledger-void/1";

// Compares the ledger with its binary mirror, record by record, under the
// home's write lock so that nothing another system is in the middle of writing
// is mistaken for a disagreement. The ledger is the truth; the mirror is
// repaired toward it and never the other way.
//
// What a stop can leave, given the order append writes in (mirror, then row):
// a mirror record for a row that was never committed. So can a rollback whose
// own void could not be written. Such a record names, as its parent, a row
// that exists. It is VOIDED by a new record naming it, wherever it sits in the
// log. Nothing was lost: the row never existed. Everything else is refused:
//
//   - a ledger row with no mirror record means mirror history is gone;
//   - an orphan record whose parent is not in the ledger means LEDGER rows
//     are gone. Rows removed from the end of the ledger leave a shorter
//     chain that still verifies, and the mirror is the only thing here that
//     can notice. Voiding those records would erase the evidence.
//
// Going on regardless is the owner's explicit act (acceptLoss). It rebuilds
// what can be rebuilt and writes what was accepted to the ledger.
export function reconcileMirror(options = {}) {
  return locked(() => reconcileLocked(options));
}

function reconcileLocked({ repair = true, acceptLoss = false } = {}) {
  const survey = () => {
    const rows = all("SELECT seq, hash FROM ledger ORDER BY seq");
    const known = new Set(rows.map((row) => `${row.seq}:${row.hash}`));
    const records = readWalRecords({ slim: true });
    const voided = new Set(records.filter((r) => r.payload?.schema === VOID_SCHEMA).map((r) => r.payload.walSeq));
    const live = records.filter((r) => r.payload?.schema === MIRROR_SCHEMA && !voided.has(r.walSeq));
    const key = (r) => `${r.payload.logicalSeq}:${r.payload.logicalHash}`;
    const mirrored = new Set(live.map(key));
    // An append that never finished was built directly on a row that exists:
    // its parent is in the ledger, one sequence number below it. A row removed
    // from the ledger takes its children's parent with it. (The single last
    // row being removed cannot be told from an unfinished append by anything
    // stored here; that needs a tip published outside this system.)
    const seqOf = new Map(rows.map((row) => [row.hash, row.seq]));
    seqOf.set(zero, 0);
    const orphans = live.filter((r) => !known.has(key(r)))
      .map((r) => ({ walSeq: r.walSeq, logicalSeq: r.payload.logicalSeq, logicalHash: r.payload.logicalHash, unfinishedAppend: seqOf.get(r.payload.prev) === r.payload.logicalSeq - 1 }));
    return {
      rows,
      orphans,
      missing: rows.filter((row) => !mirrored.has(`${row.seq}:${row.hash}`)).map((row) => row.seq),
      orphansAreUnfinishedAppends: orphans.every((o) => o.unfinishedAppend),
    };
  };
  let { rows, orphans, missing, orphansAreUnfinishedAppends } = survey();
  const result = { ok: !orphans.length && !missing.length, action: "none", rows: rows.length, orphans, missing, voided: 0, remirrored: [] };
  if (result.ok || !repair) return result;

  const ledgerShortened = orphans.length > 0 && !orphansAreUnfinishedAppends;
  if (!acceptLoss && (missing.length || ledgerShortened)) {
    result.action = missing.length ? "refused_mirror_diverged" : "refused_ledger_shortened";
    return result;
  }
  for (const orphan of orphans) {
    const { unfinishedAppend, ...named } = orphan;
    appendWalRecord("logical-ledger-void", "kernel", { schema: VOID_SCHEMA, ...named, reason: unfinishedAppend ? "an append that never finished: no row with this sequence number and hash was committed" : "accepted by the owner: the ledger row this record describes no longer exists" });
    result.voided += 1;
  }
  for (const seq of missing) {
    const row = get("SELECT * FROM ledger WHERE seq=?", seq);
    let mirror;
    try { mirror = prepareLedgerMirror({ ...row, payload: JSON.parse(row.payload) }, { recovered: "loss-accepted" }); }
    catch (error) {
      if (error?.code !== "LOG_RECORD_TOO_LARGE") throw error;
      // a row written before the size check existed: record that it exists,
      // by sequence number and hash, without its payload
      mirror = prepareLedgerMirror({ ...row, payload: null }, { recovered: "loss-accepted", payloadOmitted: true });
    }
    mirror.commit();
    result.remirrored.push(seq);
  }
  if (ledgerShortened) {
    append("log.ledger-rows-missing", "kernel", { records: orphans.length, firstSeq: orphans[0].logicalSeq, lastSeq: orphans.at(-1).logicalSeq, acceptedBy: "AGENTIC_OS_ACCEPT_LOG_LOSS" });
  }
  if (missing.length) {
    append("log.mirror-rebuilt", "kernel", { rows: missing.length, first: missing[0], last: missing.at(-1), acceptedBy: "AGENTIC_OS_ACCEPT_LOG_LOSS" });
  }
  result.action = missing.length ? "mirror_rebuilt_loss_accepted" : ledgerShortened ? "ledger_shortening_accepted" : "unfinished_append_voided";
  ({ orphans, missing } = survey());
  result.ok = !orphans.length && !missing.length;
  return result;
}

function checkRow(row, expectedSeq, expectedPrev) {
  const unsigned = {
    seq: row.seq,
    at: row.at,
    kind: row.kind,
    actor: row.actor,
    payloadHash: row.payloadHash,
    payload: row.payload,
    prev: row.prev,
  };
  if (row.seq !== expectedSeq || row.prev !== expectedPrev) return "chain order mismatch";
  if (sha256(row.payload) !== row.payloadHash) return "payload hash mismatch";
  if (unsignedHash(unsigned) !== row.hash) return "entry hash mismatch";
  const ok = crypto.verify(
    null,
    Buffer.from(canonical({ ...unsigned, hash: row.hash })),
    identity.publicKeyPem,
    Buffer.from(row.signature, "base64"),
  );
  return ok ? "" : "signature mismatch";
}

export function verify() {
  const rows = all("SELECT * FROM ledger ORDER BY seq");
  let prev = zero;
  const errors = [];
  for (const [i, row] of rows.entries()) {
    const error = checkRow(row, i + 1, prev);
    if (error) errors.push({ seq: row.seq, error });
    prev = row.hash;
  }
  return {
    ok: errors.length === 0,
    count: rows.length,
    head: rows.at(-1)?.hash || zero,
    errors,
    signer: sha256(identity.publicKeyPem),
    // what a passing result does NOT establish, said in the result itself
    notCovered: [
      "rows removed from the end: a shorter chain is still a valid chain, and detecting that needs a tip published outside this system",
      "who acted: every row is signed with the one node key, so the actor column is a label the node vouches for, not a signature by that actor",
    ],
  };
}

export function list({ limit = 100, kind = "", before = 0 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = all(
    `SELECT * FROM ledger WHERE (?='' OR kind=?) AND (?=0 OR seq<?) ORDER BY seq DESC LIMIT ?`,
    kind,
    kind,
    before,
    before,
    limit,
  );
  return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
}
