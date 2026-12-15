// bus.mjs — signed inter-agent messaging, Fraymus v13 semantics.
//
// the protocol laws, ported:
//   - messages are signed by the sender's key and hash-chained per sender:
//     each carries the hash of the sender's previous message, append-only
//   - exactly one hub runs at a time — two live hubs fork the chain and make
//     both copies unverifiable. on a single-node OS the enforcement is the
//     chain itself: a fork is DETECTABLE as two messages sharing one prevHash,
//     and detection is intrinsic — you cannot fork without leaving evidence
//   - the ping carries metadata, never content beyond bounds: bodies are
//     bounded and secret-refused like everything durable here
//
// what this is NOT yet: network transport. the bus is the durable, verifiable
// record of inter-agent messages on this node. transport is a later slice;
// the chain semantics are transport-independent by design.

import { db, get, all, run, tx } from "./store.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, now, sha256, uuid } from "./util.mjs";
import { agentSign, agentVerify, ensureAgentKey } from "./identity.mjs";
import { getAgent } from "./agents.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  body TEXT NOT NULL,
  prevHash TEXT NOT NULL,
  hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(sender, created);
CREATE INDEX IF NOT EXISTS messages_recipient ON messages(recipient, created);`);

const GENESIS_PREV = "0".repeat(64);
const validAgent = /^[A-Za-z0-9_.:-]{1,100}$/;

function tipOf(sender) {
  const row = get("SELECT hash FROM messages WHERE sender=? ORDER BY created DESC, rowid DESC LIMIT 1", sender);
  return row ? row.hash : GENESIS_PREV;
}

function messageBytes({ id, sender, recipient, body, prevHash, created }) {
  return { id, sender, recipient, body, prevHash, created };
}

// send signs and chains in one transaction: the chain tip read and the insert
// are atomic — concurrent sends cannot both claim the same prevHash through
// the door every message must pass. (within one process; the single-node
// assumption is explicit here, per v13's one-hub law.)
export function sendMessage({ sender, recipient, body }) {
  if (!validAgent.test(sender || "") || !validAgent.test(recipient || "")) throw Error("invalid sender or recipient");
  if (sender === recipient) throw Error("agents do not message themselves on the bus — a message to self is a memory write");
  if (!body || typeof body !== "string") throw Error("message body must be a string");
  if (Buffer.byteLength(body) > 8192) throw Error("message body exceeds 8 KB");
  assertNoSecrets({ body }, "Bus message");
  // the bus serves REGISTERED agents. minting keys on demand is not enough:
  // a keypair is identity machinery, but registration is existence in this
  // node's society. messages into the void are refused — caught by attack test.
  if (!getAgent(sender)) throw Error(`sender ${sender} is not a registered agent — registration is existence`);
  if (!getAgent(recipient)) throw Error(`recipient ${recipient} is not a registered agent — no messages into the void`);

  return tx(() => {
    const id = uuid();
    const created = now();
    const prevHash = tipOf(sender);
    const core = messageBytes({ id, sender, recipient, body, prevHash, created });
    const hash = sha256(canonical(core));
    const signed = agentSign(sender, { ...core, hash });
    run(
      "INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)",
      id, sender, recipient, body, prevHash, hash, signed.signature, created,
    );
    append("bus.send", sender, { id, recipient, hash, prevHash });
    return { id, sender, recipient, hash, prevHash, created, signature: signed.signature };
  });
}

export function getMessage(id) {
  return get("SELECT * FROM messages WHERE id=?", id) || null;
}

export function inbox(recipient, { limit = 50 } = {}) {
  return all("SELECT * FROM messages WHERE recipient=? ORDER BY created DESC LIMIT ?", recipient, Math.min(200, Number(limit) || 50));
}

export function sentBy(sender, { limit = 50 } = {}) {
  return all("SELECT * FROM messages WHERE sender=? ORDER BY created DESC LIMIT ?", sender, Math.min(200, Number(limit) || 50));
}

// verify a sender's whole chain: continuity, signatures, ordering.
// the negative space is the proof: gaps, forks, forgeries are not errors
// of verification — they ARE the verdicts verification exists to produce.
export function verifyChain(sender) {
  const rows = all("SELECT * FROM messages WHERE sender=? ORDER BY created ASC, rowid ASC", sender);
  const result = { sender, messages: rows.length, valid: true, breaks: [], forks: [], sigFailures: [] };
  const seenPrev = new Map(); // prevHash -> count, for fork detection
  let expectPrev = GENESIS_PREV;
  for (const row of rows) {
    if (row.prevHash !== expectPrev) {
      result.breaks.push({ id: row.id, expected: expectPrev, found: row.prevHash });
      result.valid = false;
    }
    seenPrev.set(row.prevHash, (seenPrev.get(row.prevHash) || 0) + 1);
    const core = messageBytes(row);
    const hashOk = sha256(canonical(core)) === row.hash;
    if (!hashOk) {
      result.sigFailures.push({ id: row.id, why: "hash mismatch — body or metadata altered after signing" });
      result.valid = false;
    } else {
      const pub = ensureAgentKey(sender).publicKeyHex;
      const verdict = agentVerify(pub, { ...core, hash: row.hash }, row.signature);
      if (!verdict.valid) {
        result.sigFailures.push({ id: row.id, why: "signature invalid" });
        result.valid = false;
      }
    }
    expectPrev = row.hash;
  }
  for (const [prevHash, count] of seenPrev) {
    if (count > 1 && prevHash !== GENESIS_PREV) {
      result.forks.push({ prevHash, count });
      result.valid = false;
    }
  }
  if (rows.length === 0) result.note = "no messages — an empty chain is trivially valid, which is why length is reported";
  return result;
}

// ---- artifact messages: transmutation capsules on the signed chain ----

import { putBytes, bytes as blobBytes } from "./store.mjs";
import { frameCapsule, interrogateCapsule } from "./wasmcapsule.mjs";

// send an artifact: frame the payload as a self-verifying WASM capsule,
// content-address it in the blob store, and chain the reference. the
// signature binds sender, recipient, AND the exact artifact hash in one
// sealed message — attribution and content cannot be separated.
export function sendArtifact({ sender, recipient, payload, memo = "" }) {
  const framed = frameCapsule(payload, { owner: sender, memo });
  const capsuleHash = putBytes(framed.wasm);
  const envelope = canonical({
    kind: "wasm-capsule/1",
    capsuleHash,
    memo: memo || undefined,
    bytes: framed.bytes,
  });
  const msg = sendMessage({ sender, recipient, body: envelope });
  append("bus.artifact.send", sender, { id: msg.id, recipient, capsuleHash, bytes: framed.bytes });
  return { ...msg, capsuleHash, artifactBytes: framed.bytes };
}

// receive an artifact: the medium performs its proof, the host re-proves it
// independently, and only then is the payload accepted. rejection is loud
// and carries its reason — a capsule that fails verification is evidence
// about the sender or the transport, never silent data.
export async function receiveArtifact(messageId) {
  const row = getMessage(messageId);
  if (!row) throw Error("unknown message");
  let envelope;
  try { envelope = JSON.parse(row.body); } catch { throw Error("message is not an artifact envelope"); }
  if (envelope.kind !== "wasm-capsule/1") throw Error(`unsupported artifact kind: ${envelope.kind}`);
  let wasm = null;
  try { wasm = blobBytes(envelope.capsuleHash); } catch { /* absent — the dangling case, handled below */ }
  if (!wasm) {
    return { accepted: false, verdict: "REJECTED", why: "capsule bytes absent from the blob store — the reference is dangling" };
  }
  // content-address integrity: the bytes must hash to the reference, or the store itself is corrupt
  const actualHash = sha256(wasm);
  if (actualHash !== envelope.capsuleHash) {
    return { accepted: false, verdict: "REJECTED", why: "blob store returned bytes that do not match the chained hash — storage corruption or tampering" };
  }
  const verdict = await interrogateCapsule(wasm);
  return {
    ...verdict,
    messageId,
    sender: row.sender,
    capsuleHash: envelope.capsuleHash,
    memo: envelope.memo || null,
  };
}
