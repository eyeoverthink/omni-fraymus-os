// log-full.test.mjs — the ledger and its binary mirror never disagree because
// one of them ran out of room.
//
// the claims under test:
//   1. an entry whose mirror record would be too large is refused BEFORE the
//      ledger row is written
//   2. when the binary log is full, append is refused BEFORE the ledger row is
//      written, with an error that says what to do
//   3. after either refusal both chains verify and hold the same records
//   4. boot refuses a ledger whose committed history was changed
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-logfull-test-"));

const { append, verify, reconcileMirror } = await import("../../core/ledger.mjs");
const { verifyWal } = await import("../../core/nvme.mjs");
const { get, run } = await import("../../core/store.mjs");

// A full log is normally sealed into an archive and continued (see
// log-rollover.test.mjs). These tests are about the case that remains: the
// archive cannot be written. A file where the archive folder should be does it.
const blocker = path.join(process.env.AGENTIC_OS_HOME, "log-archive");
fs.writeFileSync(blocker, "in the way");

const rows = () => get("SELECT count(*) n FROM ledger").n;
const text = (bytes) => "plain words ".repeat(Math.ceil(bytes / 12)).slice(0, bytes);
// every ledger row has exactly its own mirror record (matched by sequence
// number and hash, not by counting), and the mirror holds nothing else
const inStep = () => verifyWal({ repair: false }).ok && reconcileMirror({ repair: false }).ok;

test("an entry too large to mirror is refused before the ledger row is written", () => {
  append("test.small", "operator", { ok: true });
  const before = rows();
  // fits the ledger's own 64 KB limit, but not once the mirror wraps it
  assert.throws(() => append("test.big", "operator", { text: text(64 * 1024 - 40) }), /too large|exceeds/i);
  assert.equal(rows(), before, "no ledger row without its mirror record");
  assert.equal(verify().ok, true);
  assert.ok(inStep());
});

test("a full log that cannot be archived refuses the append before the ledger row is written", () => {
  let refused = null;
  let written = 0;
  for (let i = 0; i < 400 && !refused; i++) {
    const before = rows();
    try { append("test.fill", "operator", { i, text: text(60 * 1024) }); written++; }
    catch (error) {
      refused = error;
      assert.equal(rows(), before, "the refused entry left no ledger row");
    }
  }
  assert.ok(refused, "the log filled");
  assert.ok(written > 200, `wrote ${written} large records first`);
  assert.equal(refused.code, "LOG_FULL");
  assert.match(refused.message, /full and it could not be archived/i);
  assert.equal(verify().ok, true);
  assert.ok(inStep(), "the two chains hold the same records");
  // still refused, still in step
  assert.throws(() => append("test.after", "operator", { text: text(60 * 1024) }), (e) => e.code === "LOG_FULL");
  assert.ok(inStep());
});

test("with the log full, the scheduler refuses cleanly and a queued process does not take the system down", async () => {
  const { submitProcess, drain, getProcess } = await import("../../core/scheduler.mjs");
  // the large records left a few pages over: use them up, so that not even a one-page record fits
  assert.throws(() => { for (let i = 0; i < 64; i++) append("test.pad", "operator", { i }); }, (e) => e.code === "LOG_FULL");
  assert.throws(() => submitProcess({ kind: "custom", payload: { note: "no room to record this" } }), (e) => e.code === "LOG_FULL");
  assert.equal(get("SELECT count(*) n FROM processes").n, 0, "no process is queued that the ledger knows nothing of");

  // one that was queued while there was still room
  run("INSERT INTO processes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", "queued-before-full", "baremetal-guide", "custom", "{}", "queued", 50, new Date().toISOString(), null, null, null, null, "[]");
  let crashed = null;
  const onCrash = (error) => { crashed = error; };
  process.once("unhandledRejection", onCrash);
  drain();
  await new Promise((resolve) => setTimeout(resolve, 500));
  process.removeListener("unhandledRejection", onCrash);
  assert.equal(crashed, null, "nothing escaped the scheduler");
  const p = getProcess("queued-before-full");
  assert.equal(p.status, "failed", "it did not run, and is not left queued or running");
  assert.match(p.error, /full/i);
  assert.ok(inStep());

  // and it is not a dead end: once the archive can be written, the log is sealed and work goes on
  fs.rmSync(blocker);
  const count = rows();
  append("test.after-unblocking", "operator", {});
  assert.equal(rows(), count + 1);
  const { listLogSegments } = await import("../../core/nvme.mjs");
  assert.equal(listLogSegments().length, 1, "the full segment was sealed");
  assert.ok(inStep());
});

test("boot refuses a ledger whose committed history was changed", async () => {
  const row = get("SELECT payload FROM ledger WHERE seq=1");
  run("UPDATE ledger SET payload=? WHERE seq=1", row.payload.replace("true", "false"));
  const { bootKernel } = await import("../../core/boot.mjs");
  assert.throws(() => bootKernel(), (e) => e.code === "LEDGER_DAMAGED" && /record 1/.test(e.message));
  run("UPDATE ledger SET payload=? WHERE seq=1", row.payload);
});
