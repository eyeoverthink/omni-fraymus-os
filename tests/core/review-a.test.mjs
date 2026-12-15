// review-a.test.mjs — regression tests for the independent review of phase A.
//
// The review's central finding: nothing compared the ledger with its binary
// mirror, so several different failures left the two silently out of step.
// The claims under test:
//   1. a failed mirror write leaves neither a ledger row nor a counted record
//   2. a rolled-back transaction leaves an orphan mirror record, which
//      reconciliation finds and voids (the ledger is the truth)
//   3. a row with no mirror record at the very end (a crash between the two
//      writes) is re-mirrored; nothing is lost
//   4. a hole anywhere else is refused; accepting it is explicit and recorded
//   5. a damaged superblock copy does not let a damaged committed record pass
//      as an unfinished write
//   6. a slab with no valid superblock, or a short slab, is refused, never
//      quietly replaced by an empty one
//   7. two systems on one home do not overwrite each other's records
//   8. process recovery survives a malformed trace, does not trust a pid, and
//      runs at boot
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-review-a-test-"));

const nvme = await import("../../core/nvme.mjs");
const { verifyWal, kvWrite, slabPath, NVME_PAGE } = nvme;
const { append, verify, reconcileMirror, list: ledgerList } = await import("../../core/ledger.mjs");
const { get, all, run, tx, kvSet } = await import("../../core/store.mjs");

const WAL_START = 2050;
const rows = () => get("SELECT count(*) n FROM ledger").n;
const lastSeq = () => get("SELECT max(seq) n FROM ledger").n;
let freshCount = 0;
const freshNvme = () => import(`../../core/nvme.mjs?review-${++freshCount}`);

function poke(offset, change) {
  const fd = fs.openSync(slabPath, "r+");
  const b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, offset);
  const before = b[0];
  b[0] = change(before);
  fs.writeSync(fd, b, 0, 1, offset);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  return () => poke(offset, () => before);
}
const flip = (offset) => poke(offset, (v) => v ^ 1);
function newestSuperblockPage() {
  const fd = fs.openSync(slabPath, "r");
  const gen = (page) => { const b = Buffer.alloc(NVME_PAGE); fs.readSync(fd, b, 0, NVME_PAGE, page * NVME_PAGE); return b.readBigUInt64LE(16); };
  const newest = gen(0) > gen(1) ? 0 : 1;
  fs.closeSync(fd);
  return newest;
}
// every record so far is one page, so the last committed frame is here
const lastFrameOffset = () => (verifyWal({ repair: false }).superblockHead - 1) * NVME_PAGE;

for (let i = 0; i < 6; i++) append("test.seed", "operator", { i });

test("a failed mirror write leaves neither a ledger row nor a counted record", () => {
  for (const failOn of [1, 2]) { // 1: the frame write, 2: the superblock write
    const before = rows();
    const walBefore = verifyWal({ repair: false });
    const real = fs.fsyncSync;
    let calls = 0;
    fs.fsyncSync = (...args) => { if (++calls === failOn) throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); return real(...args); };
    try { assert.throws(() => append("test.eio", "operator", { failOn }), /EIO/); }
    finally { fs.fsyncSync = real; }
    assert.equal(rows(), before, `fail on flush ${failOn}: no ledger row`);
    assert.equal(verifyWal({ repair: false }).superblockSeq, walBefore.superblockSeq, `fail on flush ${failOn}: the record is not counted`);
    append("test.after-eio", "operator", { failOn });
    assert.equal(rows(), before + 1);
    assert.equal(verifyWal({ repair: false }).ok, true);
    const state = reconcileMirror({ repair: false });
    assert.equal(state.ok, true, `fail on flush ${failOn}: ledger and mirror agree: ${JSON.stringify(state)}`);
    assert.deepEqual(state.orphans, []);
  }
});

test("a rolled-back transaction voids its own mirror record at once", () => {
  const before = rows();
  assert.throws(() => tx(() => { append("test.rolled-back", "operator", { n: 1 }); throw Error("caller changed its mind"); }), /changed its mind/);
  assert.equal(rows(), before);
  const state = reconcileMirror({ repair: false });
  assert.equal(state.ok, true, "nothing is left for a later boot to find");
  append("test.after-rollback", "operator", {});
  assert.equal(reconcileMirror({ repair: false }).ok, true, "the reused sequence number is not confused with the voided record");
});

// a mirror record for a ledger row that does not exist, as a stop between the
// mirror write and the commit leaves it
const lastHash = () => get("SELECT hash FROM ledger ORDER BY seq DESC LIMIT 1").hash;
const orphan = (seq, prev = lastHash()) => nvme.appendWalRecord("logical-ledger", "operator", { schema: "agentic-os.logical-ledger-mirror/1", logicalSeq: seq, logicalHash: String(seq).padStart(64, "f"), prev, kind: "test.never-committed" });

test("an append that never finished is voided, even after the system has gone on writing", () => {
  orphan(lastSeq() + 1);
  append("test.written-after-the-stop", "operator", {}); // another system, or this one before its next boot
  append("test.written-after-the-stop", "operator", {});
  const seen = reconcileMirror({ repair: false });
  assert.equal(seen.ok, false);
  assert.equal(seen.orphans.length, 1);
  const count = rows();
  const fixed = reconcileMirror({ repair: true });
  assert.equal(fixed.ok, true);
  assert.equal(fixed.action, "unfinished_append_voided");
  assert.equal(fixed.voided, 1);
  assert.equal(rows(), count, "reconciliation never changes the ledger");
  assert.equal(reconcileMirror({ repair: false }).ok, true);
});

test("rows removed from the end of the ledger are noticed by the mirror, and refused", () => {
  for (let i = 0; i < 4; i++) append("test.to-be-cut", "operator", { i });
  const cut = all("SELECT * FROM ledger WHERE seq > ?", lastSeq() - 3);
  run("DELETE FROM ledger WHERE seq > ?", lastSeq() - 3);
  assert.equal(verify().ok, true, "the shortened chain still verifies on its own: that is why the mirror matters");

  const refused = reconcileMirror({ repair: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.action, "refused_ledger_shortened");
  assert.equal(refused.orphans.length, 3);
  assert.deepEqual(refused.orphans.map((o) => o.unfinishedAppend), [true, false, false], "only the first could have been an append that never finished");
  assert.equal(refused.voided, 0, "the evidence is not voided away");
  assert.equal(reconcileMirror({ repair: false }).orphans.length, 3);

  for (const row of cut) run("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)", row.seq, row.at, row.kind, row.actor, row.payloadHash, row.payload, row.prev, row.hash, row.signature);
  assert.equal(reconcileMirror({ repair: false }).ok, true);
});

test("a mirror record whose parent row is not in the ledger is not an unfinished append: refused", () => {
  orphan(lastSeq() + 1, "9".repeat(64));
  append("test.after-orphan", "operator", {});
  const refused = reconcileMirror({ repair: true });
  assert.equal(refused.action, "refused_ledger_shortened");
  const accepted = reconcileMirror({ repair: true, acceptLoss: true });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.action, "ledger_shortening_accepted");
  assert.ok(ledgerList({ kind: "log.ledger-rows-missing", limit: 1 })[0], "the acceptance is on the ledger");
});

test("a ledger row with no mirror record is refused, even the last one; accepting is explicit and recorded", () => {
  for (let i = 0; i < 6; i++) append("test.more", "operator", { i }); // so the last records are all ledger rows
  flip(lastFrameOffset() + 200);
  assert.equal(verifyWal({ repair: true, acceptLoss: true }).lostRecords, 1);
  const one = reconcileMirror({ repair: true });
  assert.equal(one.ok, false, "append writes the mirror first, so a stop cannot leave this: it is not repaired silently");
  assert.equal(one.action, "refused_mirror_diverged");
  assert.deepEqual(one.missing, [lastSeq()]);

  const wal = verifyWal({ repair: false });
  flip((wal.superblockHead - 3) * NVME_PAGE + 200);
  assert.equal(verifyWal({ repair: true, acceptLoss: true }).lostRecords, 3);
  const refused = reconcileMirror({ repair: true });
  assert.equal(refused.action, "refused_mirror_diverged");
  assert.equal(refused.missing.length, 4);
  assert.equal(reconcileMirror({ repair: false }).missing.length, 4, "refusing changed nothing");

  const count = rows();
  const accepted = reconcileMirror({ repair: true, acceptLoss: true });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.action, "mirror_rebuilt_loss_accepted");
  assert.equal(accepted.remirrored.length, 4);
  const note = ledgerList({ kind: "log.mirror-rebuilt", limit: 1 })[0];
  assert.ok(note, "the acceptance is on the ledger");
  assert.equal(note.payload.rows, 4);
  assert.equal(rows(), count + 1);
  assert.equal(reconcileMirror({ repair: false }).ok, true);
  assert.equal(verifyWal({ repair: false }).ok, true);
});

test("a record built on an index that has since moved is refused, not written over the newer one", () => {
  const entry = (seq) => ({ seq, hash: String(seq).padStart(64, "a"), kind: "test.stale", at: new Date().toISOString(), actor: "operator", payloadHash: "0".repeat(64), payload: {} });
  const records = verifyWal({ repair: false }).validRecords;
  const built = nvme.prepareLedgerMirror(entry(9001));
  kvWrite("something else is written first");
  assert.throws(() => built.commit(), (e) => e.code === "LOG_STALE_FRAME");
  assert.equal(verifyWal({ repair: false }).validRecords, records + 1, "only the newer record is there");
  assert.equal(reconcileMirror({ repair: false }).ok, true);
});

test("a lost superblock copy with a wiped last frame: the ledger row is still caught by reconciliation", async () => {
  append("test.will-be-wiped", "operator", {});
  const undoSb = flip(newestSuperblockPage() * NVME_PAGE + 30);
  const undoFrame = flip(lastFrameOffset()); // the magic itself: the page now looks like the end of the log
  const fresh = await freshNvme();
  const seen = fresh.verifyWal({ repair: false });
  assert.equal(seen.superblockCopies, 1);
  assert.ok(seen.notCovered.some((line) => /superblock/.test(line)), "the verifier says this case is beyond it");
  const mirror = reconcileMirror({ repair: true });
  assert.equal(mirror.ok, false, "the row has no mirror record, and that is refused");
  assert.equal(mirror.action, "refused_mirror_diverged");
  undoFrame();
  undoSb();
  assert.equal(reconcileMirror({ repair: false }).ok, true);
});

test("a damaged superblock copy does not let a damaged committed record pass as an unfinished write", async () => {
  const sbOffset = newestSuperblockPage() * NVME_PAGE + 30;
  const undoSb = flip(sbOffset);
  const undoFrame = flip(lastFrameOffset() + 200);
  const before = fs.readFileSync(slabPath);
  const fresh = await freshNvme();
  for (const repair of [false, true]) {
    const result = fresh.verifyWal({ repair });
    assert.equal(result.ok, false);
    assert.equal(result.action, "refused_committed_damage", `repair:${repair}`);
    assert.equal(result.lostIsLowerBound, true, "with one superblock copy gone, the count of lost records is a minimum");
    assert.ok(result.lostRecords >= 1);
  }
  assert.ok(before.equals(fs.readFileSync(slabPath)), "nothing on disk was changed");
  undoFrame();

  // the superblock copy alone is a crash mid-write: rolled forward, and both copies healed
  const alone = await freshNvme();
  const rolled = alone.verifyWal({ repair: true });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.lostRecords, 0);
  const healed = await freshNvme();
  const after = healed.verifyWal({ repair: false });
  assert.equal(after.ok, true);
  assert.equal(after.superblockCopies, 2, "both superblock copies are valid again");
  assert.equal(verifyWal({ repair: false }).ok, true, "the first system sees the same log");
  void undoSb;
});

test("a slab with no valid superblock, or a short slab, is refused and left as it is", async () => {
  const undo = [flip(30), flip(NVME_PAGE + 30)];
  const before = fs.readFileSync(slabPath);
  const a = await freshNvme();
  assert.throws(() => a.verifyWal({ repair: true }), (e) => e.code === "SLAB_DAMAGED");
  assert.ok(before.equals(fs.readFileSync(slabPath)), "the slab was not reinitialised");
  for (const u of undo) u();

  const size = fs.statSync(slabPath).size;
  fs.truncateSync(slabPath, size - 1);
  const b = await freshNvme();
  assert.throws(() => b.verifyWal({ repair: true }), (e) => e.code === "SLAB_DAMAGED" && /short/.test(e.message));
  assert.equal(fs.statSync(slabPath).size, size - 1, "the short slab was not replaced");
  fs.truncateSync(slabPath, size);
  assert.equal(verifyWal({ repair: false }).ok, true);
});

test("two systems on one home do not overwrite each other's records", async () => {
  const other = await freshNvme();
  const start = verifyWal({ repair: false }).validRecords;
  kvWrite("from the first system");
  other.kvWrite("from the second system");
  kvWrite("from the first system again");
  append("test.shared", "operator", { after: "both" });
  const end = verifyWal({ repair: false });
  assert.equal(end.ok, true);
  assert.equal(end.validRecords, start + 4, "all four records are there");
  assert.equal(other.verifyWal({ repair: false }).validRecords, start + 4);
  assert.equal(reconcileMirror({ repair: false }).ok, true);
});

test("the verify tool does not repair unless asked", async () => {
  const { callTool } = await import("../../core/kernel.mjs");
  await import("../../core/tools.mjs");
  const head = verifyWal({ repair: false }).superblockHead;
  const garbage = Buffer.alloc(NVME_PAGE);
  garbage.writeUInt32LE(0x314c5741, 0);
  const fd = fs.openSync(slabPath, "r+");
  // the tool call itself is recorded (one page) before the tool runs, so the
  // unfinished frame is planted where the head will be by then
  fs.writeSync(fd, garbage, 0, NVME_PAGE, (head + 1) * NVME_PAGE);
  fs.closeSync(fd);
  const seen = (await callTool("nvme_wal_verify", {}, { actor: "operator" })).result;
  assert.equal(seen.repaired, false);
  assert.equal(seen.action, "needs_tail_clear");
  // (the tool's own result record is then written over the planted page, so
  // what "looking" left on disk cannot be checked after the call returns)
});

test("process recovery survives a malformed trace, does not trust a pid, and runs at boot", async () => {
  const { recoverProcesses, getProcess, systemInstance } = await import("../../core/scheduler.mjs");
  const insert = (id, trace) => run(
    "INSERT INTO processes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    id, "baremetal-guide", "custom", "{}", "running", 50, new Date().toISOString(), new Date().toISOString(), null, null, null,
    typeof trace === "string" ? trace : JSON.stringify(trace),
  );
  insert("trace-not-json", "{nonsense");
  insert("trace-not-array", "{}");
  // pid 4 is the Windows System process and pid 1 is init elsewhere: alive, and not ours
  insert("live-pid-no-lease", [{ event: "started", pid: process.platform === "win32" ? 4 : 1 }]);
  insert("stale-lease", [{ event: "started", instance: "gone-system", pid: process.ppid }]);
  kvSet("system-lease:gone-system", { pid: process.ppid, at: Date.now() - 10 * 60 * 1000 });
  insert("fresh-lease", [{ event: "started", instance: "other-live-system", pid: process.ppid }]);
  kvSet("system-lease:other-live-system", { pid: process.ppid, at: Date.now() });

  const report = recoverProcesses();
  assert.deepEqual([...report.interrupted].sort(), ["live-pid-no-lease", "stale-lease", "trace-not-array", "trace-not-json"]);
  for (const id of report.interrupted) {
    const p = getProcess(id);
    assert.equal(p.status, "failed");
    assert.match(p.error, /interrupted/);
  }
  assert.equal(getProcess("fresh-lease").status, "running", "a system with a current lease keeps its process");
  const entry = ledgerList({ kind: "process.interrupted", limit: 20 }).find((e) => e.payload.id === "stale-lease");
  assert.ok(entry, "the closure is on the ledger with the process id");
  assert.equal(entry.actor, "baremetal-guide");
  assert.equal(entry.payload.kind, "custom");
  assert.equal(entry.payload.previousOwner, "gone-system");
  assert.equal(typeof systemInstance, "string");

  run("UPDATE processes SET status='failed' WHERE id='fresh-lease'");
  insert("found-at-boot", [{ event: "started" }]);
  const { bootKernel } = await import("../../core/boot.mjs");

  // a row too large to mirror (written before the size check existed) is rebuilt without its payload
  const big = { seq: lastSeq() + 1, hash: "e".repeat(64), prev: lastHash(), payload: JSON.stringify({ text: "plain words ".repeat(5440) }) };
  run("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)", big.seq, new Date().toISOString(), "test.legacy-big", "operator", "0".repeat(64), big.payload, big.prev, big.hash, "none");
  const rebuilt = reconcileMirror({ repair: true, acceptLoss: true });
  assert.equal(rebuilt.ok, true, "a row that can never be mirrored in full does not make the home unbootable");
  assert.deepEqual(rebuilt.remirrored, [big.seq]);
  run("DELETE FROM ledger WHERE seq=? AND hash=?", big.seq, big.hash);
  run("DELETE FROM ledger WHERE kind='log.mirror-rebuilt' AND seq>?", big.seq);
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);

  // boot names a shortened ledger as that, not as a mirror fault
  orphan(lastSeq() + 1, "9".repeat(64));
  assert.throws(() => bootKernel(), (e) => e.code === "LEDGER_SHORTENED" && /removed from the ledger/.test(e.message));
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);

  // boot refuses a home whose ledger and mirror disagree
  flip(lastFrameOffset() + 200);
  verifyWal({ repair: true, acceptLoss: true });
  assert.throws(() => bootKernel(), (e) => e.code === "MIRROR_DIVERGED");
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);

  // boot refuses damaged committed history; with the owner's setting it goes on and says what it cost
  append("test.before-damage", "operator", {});
  append("test.before-damage", "operator", {});
  flip((verifyWal({ repair: false }).superblockHead - 2) * NVME_PAGE + 200);
  assert.throws(() => bootKernel(), (e) => e.code === "LOG_DAMAGED");
  assert.equal(getProcess("found-at-boot").status, "running", "a refused boot did nothing");
  process.env.AGENTIC_OS_ACCEPT_LOG_LOSS = "1";
  try { bootKernel(); } finally { delete process.env.AGENTIC_OS_ACCEPT_LOG_LOSS; }
  const accepted = ledgerList({ kind: "log.loss-accepted", limit: 1 })[0];
  assert.ok(accepted, "what was accepted is on the ledger");
  assert.equal(accepted.payload.lostRecords, 2);
  assert.equal(accepted.payload.remirrored, 2);
  assert.equal(reconcileMirror({ repair: false }).ok, true);
  assert.equal(getProcess("found-at-boot").status, "failed", "boot runs recovery");
});
