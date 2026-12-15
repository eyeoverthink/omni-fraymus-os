// log-truth.test.mjs — the binary log must tell the truth about damage.
//
// the claims under test:
//   1. NEGATIVE CONTROL: a one-bit change anywhere in a committed frame makes
//      verification fail; restoring the bit makes it pass again
//   2. damage to a COMMITTED record is never repaired away: verification
//      reports failure, keeps the superblock where it was, and boot refuses
//   3. accepting the loss is an explicit act, names how many records were
//      lost, and leaves a log that verifies again after the next append
//   4. a record written without its superblock update is rolled forward
//      (that is a crash, not damage) and nothing is lost
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-logtruth-test-"));

const nvme = await import("../../core/nvme.mjs");
const { verifyWal, nvmeStatus, kvWrite, slabPath, NVME_PAGE } = nvme;
const { append } = await import("../../core/ledger.mjs");

const WAL_START = 2050;
const HEADER = 176;

function flip(offset, bit = 0) {
  const fd = fs.openSync(slabPath, "r+");
  const b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, offset);
  b[0] ^= 1 << bit;
  fs.writeSync(fd, b, 0, 1, offset);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
}

// six small ledger entries: with the genesis record that is seven one-page frames
for (let i = 0; i < 6; i++) append("test.fill", "operator", { i });
const frameOffset = (record) => (WAL_START + record - 1) * NVME_PAGE;

test("negative control: one changed bit in a committed frame fails verification, and restoring it passes", () => {
  const clean = verifyWal({ repair: false });
  assert.equal(clean.ok, true);
  assert.equal(clean.validRecords, 7);
  const places = {
    header: frameOffset(3) + 20,
    "previous-hash": frameOffset(3) + 45,
    "payload-hash": frameOffset(3) + 80,
    signature: frameOffset(3) + 120,
    payload: frameOffset(3) + HEADER + 2,
  };
  for (const [name, offset] of Object.entries(places)) {
    flip(offset);
    const bad = verifyWal({ repair: false });
    assert.equal(bad.ok, false, `a changed bit in the ${name} must fail`);
    assert.equal(bad.validRecords, 2, `${name}: records before the damage still count`);
    flip(offset);
    assert.equal(verifyWal({ repair: false }).ok, true, `${name}: restored`);
  }
});

test("damage to a committed record is refused, not repaired", async () => {
  flip(frameOffset(3) + HEADER + 2);
  const before = fs.readFileSync(slabPath);
  const result = verifyWal({ repair: true });
  assert.equal(result.ok, false, "verification must not report success for history it cannot verify");
  assert.equal(result.repaired, false);
  assert.equal(result.action, "refused_committed_damage");
  assert.equal(result.lostRecords, 5);
  assert.equal(result.superblockSeq, 7, "the superblock still says what was committed");
  assert.ok(before.equals(fs.readFileSync(slabPath)), "nothing on disk was changed");
  assert.equal(nvmeStatus().wal.ok, false);

  const { bootKernel } = await import("../../core/boot.mjs");
  assert.throws(() => bootKernel(), /committed|damage/i, "boot refuses to continue over damaged history");
});

test("accepting the loss is explicit, counted, and leaves a log that verifies after the next append", () => {
  const result = verifyWal({ repair: true, acceptLoss: true });
  assert.equal(result.action, "truncated_loss_accepted");
  assert.equal(result.lostRecords, 5);
  assert.equal(result.ok, false, "the call that discards history does not call itself a success");
  assert.equal(result.validRecords, 2);

  const after = verifyWal({ repair: false });
  assert.equal(after.ok, true);
  assert.equal(after.superblockSeq, 2);

  kvWrite("first write after the loss");
  kvWrite("second write after the loss");
  const later = verifyWal({ repair: false });
  assert.equal(later.ok, true, "no stale frame from the discarded history is picked up again");
  assert.equal(later.validRecords, 4);
});

test("a record written without its superblock update is rolled forward and nothing is lost", async () => {
  const committed = verifyWal({ repair: false }).validRecords;
  // Remove the newest superblock copy: what a kill between the frame write and
  // the superblock write leaves behind is the older copy plus one extra frame.
  const fd = fs.openSync(slabPath, "r+");
  const generation = (page) => { const b = Buffer.alloc(NVME_PAGE); fs.readSync(fd, b, 0, NVME_PAGE, page * NVME_PAGE); return b.readBigUInt64LE(16); };
  const newest = generation(0) > generation(1) ? 0 : 1;
  fs.writeSync(fd, Buffer.alloc(NVME_PAGE), 0, NVME_PAGE, newest * NVME_PAGE);
  fs.fsyncSync(fd);
  fs.closeSync(fd);

  const fresh = await import("../../core/nvme.mjs?after-crash");
  const seen = fresh.verifyWal({ repair: false });
  assert.equal(seen.ok, false);
  assert.equal(seen.action, "needs_roll_forward");
  assert.equal(seen.validRecords, committed);
  assert.equal(seen.superblockSeq, committed - 1);

  const rolled = fresh.verifyWal({ repair: true });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.action, "rolled_forward");
  assert.equal(rolled.lostRecords, 0);
  assert.equal(rolled.superblockSeq, committed);
  assert.equal(fresh.verifyWal({ repair: false }).ok, true);
});
