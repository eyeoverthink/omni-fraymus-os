// log-rollover.test.mjs — a full log is sealed and continued, not a dead end.
//
// the claims under test:
//   1. when the log region fills, the segment is sealed into a signed archive
//      and writing continues: no refusal, no lost record, one unbroken chain
//   2. reconciliation still finds every ledger row's mirror record, whichever
//      segment holds it
//   3. NEGATIVE CONTROLS: a changed byte in an archive, a changed manifest, a
//      missing archive each fail verification and stop boot; restored, pass
//   4. a rotation interrupted at ANY of its durable steps loses nothing and
//      completes or is redone on the next use
//   5. a lost archive is not a permanent dead end: the owner can acknowledge
//      it, and the acknowledgement is itself signed and stays visible
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-rollover-test-"));

const nvme = await import("../../core/nvme.mjs");
const { verifyWal, rotateLog, listLogSegments, kvWrite } = nvme;
const { append, verify, reconcileMirror } = await import("../../core/ledger.mjs");
const { get } = await import("../../core/store.mjs");

const archiveDir = path.join(process.env.AGENTIC_OS_HOME, "log-archive");
const rows = () => get("SELECT count(*) n FROM ledger").n;
const text = (bytes) => "plain words ".repeat(Math.ceil(bytes / 12)).slice(0, bytes);
let freshCount = 0;
const freshNvme = () => import(`../../core/nvme.mjs?rollover-${++freshCount}`);
const healthy = () => {
  const wal = verifyWal({ repair: false, fresh: true });
  assert.equal(wal.ok, true, `log verifies: ${wal.action} ${JSON.stringify(wal.errors)}`);
  const mirror = reconcileMirror({ repair: false });
  assert.equal(mirror.ok, true, `ledger and mirror agree: missing ${mirror.missing.length}, orphans ${mirror.orphans.length}`);
  assert.equal(verify().ok, true);
  return wal;
};

test("sealing a segment: the chain continues and every record is still found", () => {
  for (let i = 0; i < 5; i++) append("test.before", "operator", { i });
  const before = verifyWal({ repair: false });
  assert.equal(before.segment, 0);

  const manifest = rotateLog();
  assert.equal(manifest.segment, 0);
  assert.equal(manifest.baseSeq, 0);
  assert.equal(manifest.lastSeq, before.totalRecords);
  assert.equal(manifest.tip, before.tip);
  assert.ok(fs.existsSync(path.join(archiveDir, "segment-000000.bin")));

  const after = verifyWal({ repair: false });
  assert.equal(after.ok, true);
  assert.equal(after.segment, 1);
  assert.equal(after.baseSeq, before.totalRecords);
  assert.equal(after.validRecords, 0, "the new segment is empty");
  assert.equal(after.totalRecords, before.totalRecords, "nothing was dropped from the count");
  assert.equal(after.tip, before.tip, "the next record will chain to the last one sealed");

  for (let i = 0; i < 3; i++) append("test.after", "operator", { i });
  const wal = healthy();
  assert.equal(wal.totalRecords, before.totalRecords + 3);
  assert.equal(rotateLog().previousManifestHash.length, 64);
  assert.equal(rotateLog(), null, "sealing an empty segment does nothing");
  assert.equal(listLogSegments().length, 2);
  healthy();
});

test("a second system sees the rotation and continues the same chain", async () => {
  const other = await freshNvme();
  append("test.first-system", "operator", {});
  other.kvWrite("from the second system, after a rotation it did not perform");
  rotateLog();
  other.kvWrite("and after another");
  append("test.first-system", "operator", {});
  assert.equal(other.verifyWal({ repair: false }).ok, true);
  healthy();
});

test("negative controls: a changed archive, a changed manifest and a missing archive each fail, and stop boot", async () => {
  const bin = path.join(archiveDir, "segment-000000.bin");
  const man = path.join(archiveDir, "segment-000000.json");
  const refused = (what) => {
    const wal = verifyWal({ repair: true, fresh: true });
    assert.equal(wal.ok, false, `${what} must fail verification`);
    assert.equal(wal.action, "refused_archive_damaged", what);
    assert.ok(wal.errors.some((e) => e.segment === 0), `${what}: the error names the segment`);
  };

  const bytes = fs.readFileSync(bin);
  const changed = Buffer.from(bytes); changed[300] ^= 1;
  fs.writeFileSync(bin, changed);
  refused("one changed bit in the archive");
  const { bootKernel } = await import("../../core/boot.mjs");
  assert.throws(() => bootKernel(), (e) => e.code === "LOG_ARCHIVE_DAMAGED");
  fs.writeFileSync(bin, bytes);
  healthy();

  const manifestText = fs.readFileSync(man, "utf8");
  const manifest = JSON.parse(manifestText);
  for (const [field, value] of [["lastSeq", manifest.lastSeq + 1], ["tip", "0".repeat(64)], ["bytesSha256", "1".repeat(64)], ["baseSeq", 1]]) {
    fs.writeFileSync(man, JSON.stringify({ ...manifest, [field]: value }));
    refused(`a changed ${field} in the manifest`);
  }
  fs.writeFileSync(man, manifestText);
  healthy();

  fs.renameSync(bin, bin + ".away");
  refused("a missing archive");
  fs.renameSync(bin + ".away", bin);
  fs.renameSync(man, man + ".away");
  refused("a missing manifest");
  fs.renameSync(man + ".away", man);
  healthy();
});

test("a rotation interrupted at any durable step loses nothing", async () => {
  for (let failAt = 1; failAt <= 12; failAt++) {
    append("test.before-interrupted-rotation", "operator", { failAt });
    kvWrite(`kv before ${failAt}`);
    const before = { total: verifyWal({ repair: false }).totalRecords, rows: rows(), segments: listLogSegments().length };
    const real = fs.fsyncSync;
    let calls = 0;
    let threw = false;
    fs.fsyncSync = (...args) => { if (++calls === failAt) throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); return real(...args); };
    try { rotateLog(); } catch { threw = true; } finally { fs.fsyncSync = real; }
    if (!threw) {
      assert.ok(calls < failAt, "the rotation finished before the injected failure");
      healthy();
      break;
    }
    // what another system, or this one after a restart, finds
    const next = await freshNvme();
    const seen = next.verifyWal({ repair: true, fresh: true });
    assert.equal(seen.ok, true, `failed at flush ${failAt}: the log is usable (${seen.action} ${JSON.stringify(seen.errors)})`);
    assert.equal(seen.totalRecords, before.total, `failed at flush ${failAt}: no record lost`);
    assert.ok(listLogSegments().length >= before.segments);
    append("test.after-interrupted-rotation", "operator", { failAt });
    assert.equal(rows(), before.rows + 1);
    healthy();
    assert.ok(failAt < 12, "the rotation has fewer than twelve durable steps");
  }
});

test("a full log rolls over by itself", () => {
  const before = { segments: listLogSegments().length, rows: rows() };
  let written = 0;
  while (listLogSegments().length === before.segments && written < 300) {
    append("test.fill", "operator", { written, text: text(60 * 1024) });
    written++;
  }
  assert.ok(written > 200 && written < 300, `the region filled after ${written} large records and was sealed`);
  append("test.after-rollover", "operator", {});
  assert.equal(rows(), before.rows + written + 1, "no append was refused");
  healthy();
});

// ---- regression tests for the independent review of rollover ---------------

const { canonical } = await import("../../core/util.mjs");
const crypto = await import("node:crypto");
const identity = JSON.parse(fs.readFileSync(path.join(process.env.AGENTIC_OS_HOME, "identity.json"), "utf8"));
const manifestPath = (n) => path.join(archiveDir, `segment-${String(n).padStart(6, "0")}.json`);
const archivePath = (n) => path.join(archiveDir, `segment-${String(n).padStart(6, "0")}.bin`);
const readManifestFile = (n) => JSON.parse(fs.readFileSync(manifestPath(n), "utf8"));
// a manifest with a VALID signature and one field changed: what someone holding
// the node key could write, and what the field checks (not the signature) must catch
const resigned = (manifest, changes) => {
  const { signature, ...body } = { ...manifest, ...changes };
  return { ...body, signature: crypto.sign(null, Buffer.from(canonical(body)), identity.privateKeyPem).toString("base64") };
};
const look = () => verifyWal({ repair: false, fresh: true });

test("negative controls behind the signature: each manifest field is checked on its own", () => {
  const last = listLogSegments().length - 1;
  assert.ok(last >= 2, "several sealed segments exist");
  const cases = [
    [1, { previousManifestHash: "2".repeat(64) }, /manifest chain/],
    [1, { segment: 7 }, /different segment/],
    [1, { baseSeq: readManifestFile(1).baseSeq + 1 }, /does not continue/],
    [1, { basePrev: "3".repeat(64) }, /does not continue/],
    [last, { tip: "4".repeat(64) }, /does not continue|live segment/],
    [last, { lastSeq: readManifestFile(last).lastSeq - 1 }, /does not continue|live segment|range/],
  ];
  for (const [n, changes, expected] of cases) {
    const original = fs.readFileSync(manifestPath(n), "utf8");
    fs.writeFileSync(manifestPath(n), JSON.stringify(resigned(JSON.parse(original), changes)));
    const seen = look();
    assert.equal(seen.action, "refused_archive_damaged", `segment ${n} ${JSON.stringify(changes)}`);
    assert.match(seen.errors.map((e) => e.message).join("; "), expected, JSON.stringify(changes));
    fs.writeFileSync(manifestPath(n), original);
    assert.equal(look().ok, true, "restored");
  }
});

test("a change that keeps an archive's size and time is caught by a fresh check, and evidence uses one", async () => {
  const stat = fs.statSync(archivePath(0));
  const bytes = fs.readFileSync(archivePath(0));
  assert.equal(verifyWal({ repair: false }).ok, true); // fills the cache
  const changed = Buffer.from(bytes); changed[500] ^= 1;
  fs.writeFileSync(archivePath(0), changed);
  fs.utimesSync(archivePath(0), stat.atime, stat.mtime);
  assert.equal(look().action, "refused_archive_damaged", "a fresh check reads the bytes");
  const { captureEvidence } = await import("../../core/evidence.mjs");
  const { evidence } = captureEvidence({ phase: "rollover-cache-test", title: "fresh", claims: [] });
  assert.equal(evidence.runtime.nvme.walVerification.ok, false, "evidence never certifies an archive it did not read");
  fs.writeFileSync(archivePath(0), bytes);
  fs.utimesSync(archivePath(0), stat.atime, stat.mtime);
  assert.equal(look().ok, true);
});

test("an unfinished rotation is finished only under the lock, whoever notices it", async () => {
  append("test.before-pending", "operator", {});
  // stop the rotation just after its commit point: archive, manifest and superblock are durable, the region is not yet cleared
  const real = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = (...args) => { if (++calls === 4) throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); return real(...args); };
  try { assert.throws(() => rotateLog(), /EIO/); } finally { fs.fsyncSync = real; }
  const total = get("SELECT count(*) n FROM ledger").n;
  // a system that is already running and is only asked for status or a read
  const other = await freshNvme();
  const status = other.nvmeStatus();
  assert.equal(status.wal.ok, true, `status after an unfinished rotation: ${status.wal.action} ${JSON.stringify(status.wal.errors)}`);
  assert.equal(other.slabWritesWithoutLock(), 0, "nothing was written to the slab without the home's lock");
  append("test.after-pending", "operator", {});
  assert.equal(get("SELECT count(*) n FROM ledger").n, total + 1);
  healthy();
});

test("a slab one segment behind its archive: the missing records are found, and the archive is never overwritten", async () => {
  append("test.before-copy", "operator", {});
  const slab = fs.readFileSync(nvme.slabPath);
  append("test.sealed-after-the-copy", "operator", {});
  const sealed = rotateLog();
  const genuine = fs.readFileSync(archivePath(sealed.segment));
  append("test.after", "operator", {});
  const current = fs.readFileSync(nvme.slabPath);

  fs.writeFileSync(nvme.slabPath, slab); // the slab goes back in time; the archive folder does not
  try {
    const old = await freshNvme();
    // Byte for byte this looks like a rotation that stopped before its commit
    // point, so the log alone cannot refuse it. The ledger can: its newer rows
    // have no mirror record in this slab.
    const seen = old.verifyWal({ repair: true, fresh: true });
    assert.equal(seen.ok, true);
    assert.ok(seen.warnings.some((w) => /did not finish/.test(w)));
    const mirror = reconcileMirror({ repair: true });
    assert.equal(mirror.ok, false, "the ledger's newer rows have no mirror record");
    assert.ok(mirror.missing.length >= 1);
    // and sealing from the old slab keeps the genuine archive under another name
    old.rotateLog();
    const kept = fs.readdirSync(archiveDir).filter((n) => n.startsWith(path.basename(archivePath(sealed.segment)) + ".superseded-"));
    assert.ok(kept.some((k) => fs.readFileSync(path.join(archiveDir, k)).equals(genuine)), "the genuine archive is kept, byte for byte");
    // put it back for the rest of the suite
    const newest = kept.find((k) => fs.readFileSync(path.join(archiveDir, k)).equals(genuine));
    fs.copyFileSync(path.join(archiveDir, newest), archivePath(sealed.segment));
    fs.rmSync(path.join(archiveDir, newest));
    for (const name of fs.readdirSync(archiveDir)) if (name.startsWith(`segment-${String(sealed.segment + 1).padStart(6, "0")}.`)) fs.rmSync(path.join(archiveDir, name));
    fs.writeFileSync(manifestPath(sealed.segment), JSON.stringify(sealed, null, 2));
  } finally { fs.writeFileSync(nvme.slabPath, current); }
  healthy();
});

test("a transient read error is not a lost archive", () => {
  const real = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (String(file) === archivePath(0)) throw Object.assign(Error("EBUSY: resource busy"), { code: "EBUSY" });
    return real(file, ...rest);
  };
  let seen;
  try { seen = verifyWal({ repair: true, acceptLoss: true, fresh: true }); } finally { fs.readFileSync = real; }
  assert.equal(seen.action, "refused_archive_damaged");
  assert.match(seen.errors[0].message, /unreadable.*EBUSY/);
  assert.deepEqual(seen.acknowledgedLostSegments, [], "an archive that could not be read this once is not written off");
  assert.ok(fs.existsSync(archivePath(0)), "and its file is not set aside");
  healthy();
});

test("acknowledging losses: every damaged segment in one pass, nothing intact, nothing re-signed", async () => {
  const count = listLogSegments().length;
  assert.ok(count >= 4, `needs four sealed segments, has ${count}`);
  const untouched = [2, count - 1].map((n) => fs.readFileSync(manifestPath(n), "utf8"));
  // without the key: one archive gone, another zeroed with its manifest edited to match
  fs.renameSync(archivePath(0), archivePath(0) + ".gone");
  const one = fs.readFileSync(archivePath(1));
  fs.writeFileSync(archivePath(1), Buffer.alloc(one.length));
  const edited = { ...readManifestFile(1), bytesSha256: crypto.createHash("sha256").update(Buffer.alloc(one.length)).digest("hex") };
  fs.writeFileSync(manifestPath(1), JSON.stringify(edited));

  const refused = verifyWal({ repair: true, fresh: true });
  assert.equal(refused.action, "refused_archive_damaged");
  const accepted = verifyWal({ repair: true, acceptLoss: true, fresh: true });
  assert.notEqual(accepted.action, "refused_archive_damaged", `one pass is enough: ${JSON.stringify(accepted.errors)}`);
  assert.deepEqual(accepted.acknowledgedLostSegments, [0, 1], "both damaged segments, and only those");
  assert.deepEqual(accepted.newlyAcknowledged.map((a) => a.segment), [0, 1]);
  assert.deepEqual([2, count - 1].map((n) => fs.readFileSync(manifestPath(n), "utf8")), untouched, "no other manifest was rewritten or re-signed");
  for (const n of [2, count - 1]) assert.ok(fs.existsSync(archivePath(n)), `intact archive ${n} is still in place`);
  const marker = readManifestFile(1);
  assert.equal(marker.lost, true);
  assert.ok(marker.lastSeq >= marker.baseSeq);
  assert.equal(look().ok, true);
  assert.deepEqual(look().acknowledgedLostSegments, [0, 1], "and it stays visible");
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);
  healthy();
});

test("boot with the owner's setting records which segments were acknowledged", async () => {
  fs.renameSync(archivePath(2), archivePath(2) + ".gone");
  const { bootKernel } = await import("../../core/boot.mjs");
  assert.throws(() => bootKernel(), (e) => e.code === "LOG_ARCHIVE_DAMAGED");
  process.env.AGENTIC_OS_ACCEPT_LOG_LOSS = "1";
  try { bootKernel(); } finally { delete process.env.AGENTIC_OS_ACCEPT_LOG_LOSS; }
  const { list } = await import("../../core/ledger.mjs");
  const entry = list({ kind: "log.segment-loss-accepted", limit: 1 })[0];
  assert.ok(entry, "the acknowledgement is on the ledger");
  assert.ok(entry.payload.segments.map((s) => s.segment).includes(2), "segment 2 is named (with any earlier markers that had no entry yet)");
  healthy();
});

test("a slab written to by the older code after a rotation gets its position back", async () => {
  // the older code keeps the sequence and the chain but writes zeros over the rollover fields
  append("test.before-old-code", "operator", {});
  rotateLog();
  append("test.first-in-new-segment", "operator", {});
  const before = look();
  const fd = fs.openSync(nvme.slabPath, "r+");
  const crc32c = (data) => { let crc = 0xffffffff; for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1; } return (crc ^ 0xffffffff) >>> 0; };
  for (const page of [0, 1]) {
    const sb = Buffer.alloc(4096);
    fs.readSync(fd, sb, 0, 4096, page * 4096);
    sb.fill(0, 256, 312);
    sb.writeUInt32LE(crc32c(sb.subarray(0, 4000)), 4000);
    fs.writeSync(fd, sb, 0, 4096, page * 4096);
  }
  fs.fsyncSync(fd); fs.closeSync(fd);

  const later = await freshNvme();
  assert.equal(later.verifyWal({ repair: false, fresh: true }).ok, false, "a look reports it");
  const healed = later.verifyWal({ repair: true, fresh: true });
  assert.equal(healed.ok, true, `${healed.action} ${JSON.stringify(healed.errors)}`);
  assert.equal(healed.rolloverPositionRestored, true);
  assert.equal(healed.segment, before.segment);
  assert.equal(healed.totalRecords, before.totalRecords);
  healthy();
});


// ---- regression tests for the second review of rollover ---------------------

const archiveFiles = () => fs.readdirSync(archiveDir).filter((name) => /^segment-\d{6}\.(bin|json)$/.test(name)).sort();

test("nothing in the archive is ever deleted by verifying or booting: a slab rolled back to a segment boundary", async () => {
  // a copy of the slab taken exactly when a segment had just been sealed
  append("test.in-the-segment-that-gets-sealed", "operator", {});
  const real = fs.fsyncSync;
  let calls = 0;
  // stop a rotation before its commit point (during the manifest write): the slab still holds the whole segment
  fs.fsyncSync = (...args) => { if (++calls === 2) throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); return real(...args); };
  try { assert.throws(() => rotateLog(), /EIO/); } finally { fs.fsyncSync = real; }
  const atBoundary = fs.readFileSync(nvme.slabPath);
  rotateLog();
  append("test.later-1", "operator", {}); rotateLog();
  append("test.later-2", "operator", {}); rotateLog();
  const current = fs.readFileSync(nvme.slabPath);
  const before = archiveFiles();

  fs.writeFileSync(nvme.slabPath, atBoundary);
  try {
  const old = await freshNvme();
  const looked = old.verifyWal({ repair: false, fresh: true });
  assert.equal(looked.action, "refused_archive_damaged", "sealed segments exist beyond what this slab has reached");
  assert.match(looked.errors[0].message, /older than its archive/);
  const repaired = old.verifyWal({ repair: true, fresh: true });
  assert.equal(repaired.action, "refused_archive_damaged");
  assert.deepEqual(archiveFiles(), before, "no archive file was removed");
  assert.throws(() => old.rotateLog(), /older than its archive/i);
  assert.deepEqual(archiveFiles(), before);

  // the same with the manifest at this slab's own segment number spoiled, so it cannot be recognised
  const own = manifestPath(looked.segment);
  const ownText = fs.readFileSync(own, "utf8");
  fs.writeFileSync(own, ownText.replace(/"tip": "(.)/, (m, c) => `"tip": "${c === "0" ? "1" : "0"}`));
  assert.equal(old.verifyWal({ repair: true, fresh: true }).action, "refused_archive_damaged");
  assert.deepEqual(archiveFiles(), before, "still nothing removed");
  fs.writeFileSync(own, ownText);
  } finally { fs.writeFileSync(nvme.slabPath, current); }
  healthy();
  assert.deepEqual(archiveFiles(), before);
});

// Stop a rotation before its commit point, at the given flush: 1 = the archive
// file's flush (only a .bin.tmp is left), 2 = the manifest's flush (the .bin is
// there, the manifest is not), 3 = the superblock's flush. Returns the files left.
function failRotationAt(k) {
  const real = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = (...args) => { if (++calls === k) throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); return real(...args); };
  try { assert.throws(() => rotateLog(), /EIO/); } finally { fs.fsyncSync = real; }
}
function flipLive(recordIndex) {
  const fd = fs.openSync(nvme.slabPath, "r+");
  const at = (2050 + recordIndex) * 4096 + 200;
  const b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, at); b[0] ^= 1; fs.writeSync(fd, b, 0, 1, at); fs.fsyncSync(fd); fs.closeSync(fd);
}

test("a rotation's leftover files never hide later damage, and accepting it works", async () => {
  for (const stop of [2, "manifest"]) {
    append("test.a", "operator", {});
    append("test.b", "operator", {});
    const segment = look().segment;
    if (stop === 2) failRotationAt(2); // a lone .bin, no manifest
    else {
      // a leftover manifest too: the superblock write itself fails before reaching the disk
      const realWrite = fs.writeSync;
      let armed = true;
      fs.writeSync = (fd, buf, off, len, pos, ...rest) => {
        if (armed && typeof pos === "number" && (pos === 0 || pos === 4096) && Buffer.isBuffer(buf) && buf.subarray(0, 8).toString() === "AGOSNVME" && buf.readUInt32LE(272) === 1) { armed = false; throw Object.assign(Error("EIO: simulated"), { code: "EIO" }); }
        return realWrite(fd, buf, off, len, pos, ...rest);
      };
      try { assert.throws(() => rotateLog(), /EIO/); } finally { fs.writeSync = realWrite; }
      assert.ok(fs.existsSync(manifestPath(segment)), "the leftover manifest exists");
    }
    assert.ok(fs.existsSync(archivePath(segment)), "the leftover archive exists");
    const fresh = await freshNvme();
    const clean = fresh.verifyWal({ repair: false, fresh: true });
    assert.equal(clean.ok, true, `a leftover alone is not a fault: ${JSON.stringify(clean.errors)}`);
    assert.ok(clean.warnings.some((w) => /did not finish/.test(w)), "it is reported as a warning");

    flipLive(1);
    const damaged = fresh.verifyWal({ repair: true, fresh: true });
    assert.equal(damaged.action, "refused_committed_damage", `the real fault is reported (${stop})`);
    const accepted = fresh.verifyWal({ repair: true, acceptLoss: true, fresh: true });
    assert.equal(accepted.action, "truncated_loss_accepted", `and can be accepted (${stop})`);
    assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);
    const leftover = fs.readFileSync(archivePath(segment));
    // write past the leftover's own last sequence number, then seal: the leftover is set aside, not overwritten
    for (let i = 0; i < 6; i++) append("test.after-truncation", "operator", { i });
    healthy();
    rotateLog();
    const kept = fs.readdirSync(archiveDir).filter((n) => n.startsWith(path.basename(archivePath(segment)) + ".superseded-"));
    assert.equal(kept.length, 1, "the earlier leftover is kept under another name");
    assert.ok(fs.readFileSync(path.join(archiveDir, kept[0])).equals(leftover), "byte for byte");
    healthy();
  }
});

test("an old 'lost' marker put back after the segment was restored is refused at boot", async () => {
  const { bootKernel, recordAcknowledgedSegments } = await import("../../core/boot.mjs");
  append("test.x", "operator", {}); rotateLog();
  const n = listLogSegments().at(-1).segment;
  const bin = fs.readFileSync(archivePath(n));
  const manifest = fs.readFileSync(manifestPath(n));
  fs.renameSync(archivePath(n), archivePath(n) + ".gone4");
  const accepted = verifyWal({ repair: true, acceptLoss: true, fresh: true });
  assert.deepEqual(accepted.newlyAcknowledged.map((a) => a.segment), [n]);
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);
  recordAcknowledgedSegments();
  const marker = fs.readFileSync(manifestPath(n));
  // the owner puts the files back
  fs.writeFileSync(archivePath(n), bin);
  fs.writeFileSync(manifestPath(n), manifest);
  assert.equal(look().ok, true);
  recordAcknowledgedSegments();
  const { list } = await import("../../core/ledger.mjs");
  assert.ok(list({ kind: "log.segment-restored", limit: 5 }).some((e) => e.payload.segment === n), "the restoration is on the ledger");
  // someone with file access, without the key, puts the old marker back
  fs.renameSync(archivePath(n), archivePath(n) + ".gone5");
  fs.writeFileSync(manifestPath(n), marker);
  assert.equal(look().ok, true, "the marker itself is validly signed");
  assert.throws(() => recordAcknowledgedSegments(), (e) => e.code === "LOG_ARCHIVE_DAMAGED" && /old marker has been put back/.test(e.message));
  fs.renameSync(archivePath(n) + ".gone5", archivePath(n));
  fs.writeFileSync(manifestPath(n), manifest);
  healthy();
  void bootKernel;
});

test("an unrelated file in the archive folder is a warning, not a refusal", () => {
  const stray = path.join(archiveDir, "segment-000099.json");
  fs.writeFileSync(stray, "{}");
  fs.writeFileSync(path.join(archiveDir, "notes.txt"), "hello");
  const v = look();
  assert.equal(v.ok, true);
  assert.ok(v.warnings.some((w) => /segment-000099\.json is not a manifest signed by this node/.test(w)));
  fs.rmSync(stray);
  fs.rmSync(path.join(archiveDir, "notes.txt"));
});

test("a slab two segments behind its archive is refused, with a remedy that works", async () => {
  append("test.y", "operator", {});
  const slab = fs.readFileSync(nvme.slabPath);
  rotateLog();
  append("test.z", "operator", {});
  rotateLog();
  append("test.zz", "operator", {});
  const current = fs.readFileSync(nvme.slabPath);
  fs.writeFileSync(nvme.slabPath, slab);
  try {
    const old = await freshNvme();
    const v = old.verifyWal({ repair: true, acceptLoss: true, fresh: true });
    assert.equal(v.action, "refused_archive_damaged");
    assert.match(v.errors[0].remedy, /move the archive files for the later segments/);
  } finally { fs.writeFileSync(nvme.slabPath, current); }
  healthy();
});

test("a manifest that could not be read just now is not a lost segment", () => {
  const before = archiveFiles();
  const real = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (String(file) === manifestPath(3)) throw Object.assign(Error("EBUSY: resource busy"), { code: "EBUSY" });
    return real(file, ...rest);
  };
  let seen;
  try { seen = verifyWal({ repair: true, acceptLoss: true, fresh: true }); } finally { fs.readFileSync = real; }
  assert.equal(seen.action, "refused_archive_damaged");
  assert.match(seen.errors[0].message, /unreadable just now.*EBUSY/);
  assert.deepEqual(seen.newlyAcknowledged, []);
  assert.deepEqual(archiveFiles(), before);
  healthy();
});

test("a look lists every segment that accepting would write off, and accepting writes off no more than that", () => {
  const count = listLogSegments().length;
  const lostBefore = look().acknowledgedLostSegments;
  const targets = [count - 3, count - 1];
  for (const n of targets) fs.renameSync(archivePath(n), archivePath(n) + ".gone2");
  const seen = verifyWal({ repair: true, fresh: true });
  assert.equal(seen.action, "refused_archive_damaged");
  assert.deepEqual(seen.errors.filter((e) => e.acknowledgeable).map((e) => e.segment), targets, "both are listed before anything is accepted");
  const accepted = verifyWal({ repair: true, acceptLoss: true, fresh: true });
  assert.deepEqual(accepted.newlyAcknowledged.map((a) => a.segment), targets);
  assert.deepEqual(look().acknowledgedLostSegments, [...lostBefore, ...targets].sort((a, b) => a - b));
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);
  healthy();
});

test("an acknowledgement reaches the ledger even when the boot that made it failed afterwards", async () => {
  const { list } = await import("../../core/ledger.mjs");
  const { recordAcknowledgedSegments } = await import("../../core/boot.mjs");
  const count = listLogSegments().length;
  fs.renameSync(archivePath(count - 2), archivePath(count - 2) + ".gone3");
  // acknowledged, and then whatever called this stopped before writing anything to the ledger
  assert.deepEqual(verifyWal({ repair: true, acceptLoss: true, fresh: true }).newlyAcknowledged.map((a) => a.segment), [count - 2]);
  const recorded = () => list({ kind: "log.segment-loss-accepted", limit: 100 }).flatMap((e) => e.payload.segments.map((s) => s.segment));
  assert.ok(!recorded().includes(count - 2));
  assert.equal(reconcileMirror({ repair: true, acceptLoss: true }).ok, true);
  // the next thing to boot finds the marker has no ledger entry and writes one
  assert.deepEqual(recordAcknowledgedSegments().map((s) => s.segment).includes(count - 2), true);
  assert.ok(recorded().includes(count - 2));
  assert.deepEqual(recordAcknowledgedSegments(), [], "once");
  healthy();
});
