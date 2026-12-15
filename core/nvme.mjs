import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { home, identity, locked, holdsLock } from "./store.mjs";
import { assertNoSecrets, canonical, sha256 } from "./util.mjs";

export const NVME_PAGE = 4096;
const SLAB_PAGES = 8192;
const WAL_MAGIC = 0x314c5741;
const KV_MAGIC = 0x3156504b;
const HEADER_SIZE = 176;
const MAX_WAL_PAYLOAD = 64 * 1024;
const KV_SLOT_PAGES = 64;
const KV_SLOT_BYTES = KV_SLOT_PAGES * NVME_PAGE;
const layout = {
  weights: { start: 2n, count: 1024n, flags: "read-only/model+ngram" },
  kvRing: { start: 1026n, count: 1024n, flags: "ring/kv-cache" },
  wal: { start: 2050n, count: 4096n, flags: "append-only/ledger-wal" },
  registry: { start: 6146n, count: 2046n, flags: "reserved/ecs-registry" },
};

export const slabPath = path.join(home, "nvme-slab.img");
const archiveDir = path.join(home, "log-archive");
const ZERO = "0".repeat(64);
const SEGMENT_SCHEMA = "agentic-os.log-segment/1";
let state = null;
const prefetchCache = new Map();

function crc32c(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function nowNs() {
  return BigInt(Date.now()) * 1000000n;
}

function blank(pageCount) {
  return Buffer.alloc(Number(pageCount) * NVME_PAGE);
}

// Every write to the slab happens under the home's write lock. This is checked
// here, at the one place all of them pass through, so that a path which
// forgets the lock fails loudly instead of racing another system.
let unlockedWrites = 0;
export const slabWritesWithoutLock = () => unlockedWrites;

function writePage(fd, page, buffer) {
  if (!holdsLock()) {
    unlockedWrites += 1;
    throw Object.assign(Error("a write to the slab was attempted without the home's write lock"), { code: "SLAB_WRITE_UNLOCKED" });
  }
  fs.writeSync(fd, buffer, 0, buffer.length, Number(page) * NVME_PAGE);
  fs.fsyncSync(fd);
}

function readPage(fd, page, bytes = NVME_PAGE) {
  const buffer = Buffer.alloc(bytes);
  const read = fs.readSync(fd, buffer, 0, bytes, Number(page) * NVME_PAGE);
  if (read !== bytes) throw Error(`short slab read at page ${page}`);
  return buffer;
}

function encodeSuperblock(sb) {
  const buffer = blank(1);
  buffer.write("AGOSNVME", 0, "ascii");
  buffer.writeUInt32LE(1, 8);
  buffer.writeUInt32LE(NVME_PAGE, 12);
  buffer.writeBigUInt64LE(BigInt(sb.generation), 16);
  buffer.writeBigUInt64LE(BigInt(sb.walHead), 24);
  buffer.writeBigUInt64LE(BigInt(sb.walSeq), 32);
  buffer.writeBigUInt64LE(BigInt(sb.kvCursor), 40);
  buffer.writeBigUInt64LE(BigInt(sb.prefetchOps), 48);
  Buffer.from(sb.walTip, "hex").copy(buffer, 56);
  // Rollover (all zero in a slab written before it existed, which reads as
  // segment 0 starting from nothing: the same thing).
  buffer.writeBigUInt64LE(BigInt(sb.segment ?? 0), 256);
  buffer.writeBigUInt64LE(BigInt(sb.baseSeq ?? 0), 264);
  buffer.writeUInt32LE(sb.rotating ? 1 : 0, 272);
  Buffer.from(sb.basePrev ?? ZERO, "hex").copy(buffer, 280);
  let offset = 96;
  for (const region of Object.values(layout)) {
    buffer.writeBigUInt64LE(region.start, offset);
    buffer.writeBigUInt64LE(region.count, offset + 8);
    offset += 16;
  }
  buffer.writeUInt32LE(crc32c(buffer.subarray(0, 4000)), 4000);
  return buffer;
}

function validSuperblock(buffer) {
  return buffer.subarray(0, 8).toString("ascii") === "AGOSNVME"
    && buffer.readUInt32LE(8) === 1
    && buffer.readUInt32LE(12) === NVME_PAGE
    && buffer.readUInt32LE(4000) === crc32c(buffer.subarray(0, 4000));
}

function decodeSuperblock(buffer) {
  return {
    generation: Number(buffer.readBigUInt64LE(16)),
    walHead: Number(buffer.readBigUInt64LE(24)),
    walSeq: Number(buffer.readBigUInt64LE(32)),
    kvCursor: Number(buffer.readBigUInt64LE(40)),
    prefetchOps: Number(buffer.readBigUInt64LE(48)),
    walTip: buffer.subarray(56, 88).toString("hex"),
    segment: Number(buffer.readBigUInt64LE(256)),
    baseSeq: Number(buffer.readBigUInt64LE(264)),
    rotating: buffer.readUInt32LE(272) === 1,
    basePrev: buffer.subarray(280, 312).toString("hex"),
  };
}

function commitSuperblock() {
  state.sb.generation += 1;
  const slot = state.sb.generation % 2 === 0 ? 0n : 1n;
  writePage(state.fd, slot, encodeSuperblock(state.sb));
}

function loadSuperblock(fd) {
  const candidates = [];
  for (const page of [0n, 1n]) {
    try {
      const buffer = readPage(fd, page);
      if (validSuperblock(buffer)) candidates.push(decodeSuperblock(buffer));
    } catch { }
  }
  if (!candidates.length) return null;
  const newest = candidates.sort((a, b) => b.generation - a.generation)[0];
  return { ...newest, copies: candidates.length };
}

function damaged(message) {
  return Object.assign(Error(`${message} Nothing was changed. Restore the slab from a copy; it is never replaced with an empty one while it holds data.`), { code: "SLAB_DAMAGED" });
}

// Another system sharing this home may have written since this one last
// looked. The superblock on disk is the shared state; the copy in memory is
// only a cache of it, refreshed before every append and every verification.
function refresh(s, mayWrite = true) {
  const disk = loadSuperblock(s.fd);
  if (!disk) throw damaged("The slab no longer has a valid superblock.");
  const { copies, ...sb } = disk;
  s.copies = copies;
  // Always the disk's copy. Every write to the slab happens under the home's
  // write lock, so what is on disk is complete and current; comparing
  // generations to decide would let two systems keep different indexes that
  // happen to carry the same number.
  s.sb = sb;
  // a rotation that was interrupted after its commit point: finish it before
  // anything reads or writes the log region
  if (s.sb.rotating) {
    if (!mayWrite) throw Object.assign(Error("a log rotation is unfinished"), { code: "LOG_ROTATION_UNFINISHED" });
    // Only ever under the lock. A caller that is merely reading (status, a KV
    // read) takes the lock for this, and looks again once it has it: the
    // system that began the rotation may have finished it meanwhile.
    if (holdsLock()) finishRotation(s);
    else locked(() => refresh(s));
  }
  return s;
}

function ensureSlab() {
  if (state) return state;
  // opening, and creating a slab that does not exist yet, under the lock: two
  // systems starting together must not both initialise it
  return locked(openSlab);
}

function openSlab() {
  if (state) return state;
  const full = SLAB_PAGES * NVME_PAGE;
  const size = fs.existsSync(slabPath) ? fs.statSync(slabPath).size : -1;
  // A slab that exists but is short has lost data. It is refused, not replaced.
  if (size > 0 && size < full) throw damaged(`The slab file is short: ${size} of ${full} bytes.`);
  if (size <= 0) {
    const tmp = slabPath + ".tmp";
    fs.writeFileSync(tmp, Buffer.alloc(0), { mode: 0o600 });
    fs.truncateSync(tmp, SLAB_PAGES * NVME_PAGE);
    fs.renameSync(tmp, slabPath);
  }
  const fd = fs.openSync(slabPath, "r+");
  const loaded = loadSuperblock(fd);
  if (!loaded) {
    // No valid superblock. That is a new slab only if nothing was ever written
    // to it. If either superblock page or the first log page holds anything,
    // this slab had a history and both copies of its index are gone.
    const used = [0n, 1n, layout.wal.start].some((page) => readPage(fd, page).some((byte) => byte !== 0));
    if (used) { fs.closeSync(fd); throw damaged("The slab holds data but neither superblock copy is valid."); }
  }
  const { copies = 2, ...sb } = loaded ?? {};
  state = { fd, sb: loaded ? sb : null, copies };
  if (!state.sb) {
    state.sb = {
      generation: 0,
      walHead: Number(layout.wal.start),
      walSeq: 0,
      kvCursor: 0,
      prefetchOps: 0,
      walTip: "0".repeat(64),
      segment: 0,
      baseSeq: 0,
      rotating: false,
      basePrev: ZERO,
    };
    commitSuperblock();
    commitSuperblock();
    appendWalRecord("genesis", "kernel", { schema: "agentic-os.nvme-genesis/1", layout: slabLayout() });
  }
  return state;
}

function slabLayout() {
  const out = {};
  for (const [name, region] of Object.entries(layout)) {
    out[name] = {
      startPage: Number(region.start),
      pages: Number(region.count),
      bytes: Number(region.count) * NVME_PAGE,
      flags: region.flags,
    };
  }
  return out;
}

function actorHash(actor) {
  return crypto.createHash("sha256").update(String(actor)).digest().subarray(0, 8);
}

function sign(bytes) {
  return crypto.sign(null, bytes, identity.privateKeyPem);
}

function verifySignature(bytes, signature) {
  return crypto.verify(null, bytes, identity.publicKeyPem, signature);
}

// Building a frame and writing it are separate steps so that a caller with a
// second store to keep in step (the ledger) can find out that the record will
// not fit BEFORE it writes anything anywhere.
function buildWalFrame(kind, actor, payload = {}) {
  const s = refresh(ensureSlab());
  const payloadText = canonical(payload ?? {});
  const payloadBytes = Buffer.from(payloadText);
  if (payloadBytes.length > MAX_WAL_PAYLOAD) throw Object.assign(Error("NVMe WAL payload exceeds 64 KB: the record is too large to mirror"), { code: "LOG_RECORD_TOO_LARGE" });
  const frameBytes = Math.ceil((HEADER_SIZE + payloadBytes.length) / NVME_PAGE) * NVME_PAGE;
  const frame = Buffer.alloc(frameBytes);
  const seq = s.sb.walSeq + 1;
  frame.writeUInt32LE(WAL_MAGIC, 0);
  frame.writeUInt16LE(kind === "genesis" ? 1 : kind === "kv.write" ? 0x40 : kind === "prefetch" ? 0x41 : 0x10, 4);
  frame.writeUInt16LE(0, 6);
  frame.writeBigUInt64LE(BigInt(seq), 8);
  frame.writeBigUInt64LE(nowNs(), 16);
  actorHash(actor).copy(frame, 24);
  frame.writeUInt32LE(payloadBytes.length, 32);
  Buffer.from(s.sb.walTip, "hex").copy(frame, 40);
  Buffer.from(sha256(payloadBytes), "hex").copy(frame, 72);
  payloadBytes.copy(frame, HEADER_SIZE);
  const signed = frame.subarray(0, 104);
  sign(signed).copy(frame, 112);
  frame.writeUInt32LE(crc32c(frame.subarray(0, 104)), 104);

  const walEnd = Number(layout.wal.start + layout.wal.count);
  const pagesNeeded = frameBytes / NVME_PAGE;
  if (s.sb.walHead + pagesNeeded > walEnd) {
    // The region is full. Seal what it holds into an archive and go on in an
    // empty region. The frame just built stays valid: the sequence number and
    // the chain continue across the seal, only the position changes.
    try { rotate(s); }
    catch (error) {
      // a seal that failed after its commit point is finished by the next refresh: nothing to report as full
      let sealed = false;
      try { refresh(s); sealed = s.sb.walHead === Number(layout.wal.start) && !s.sb.rotating; } catch { }
      if (sealed) return buildWalFrame(kind, actor, payload);
      const used = s.sb.walHead - Number(layout.wal.start);
      throw Object.assign(
        Error(`NVMe WAL slab full and it could not be archived (${error.message}): this record needs ${pagesNeeded} of ${Number(layout.wal.count)} pages. No record was written; sealing is attempted again on the next append.`),
        { code: "LOG_FULL", cause: error, detail: { pagesUsed: used, pagesTotal: Number(layout.wal.count), pagesNeeded } },
      );
    }
  }
  return { frame, seq, pagesNeeded, generation: s.sb.generation };
}

function writeWalFrame({ frame, seq, pagesNeeded, generation }) {
  const s = refresh(ensureSlab());
  // built on a head that this system or another has since moved past
  if (seq !== s.sb.walSeq + 1 || generation !== s.sb.generation)
    throw Object.assign(Error("NVMe WAL frame is stale: another record was written after it was built"), { code: "LOG_STALE_FRAME" });
  const before = { ...s.sb };
  try {
    writePage(s.fd, s.sb.walHead, frame);
    s.sb.walTip = sha256(frame);
    s.sb.walHead += pagesNeeded;
    s.sb.walSeq = seq;
    commitSuperblock();
  } catch (error) {
    // The record is not counted. Put the index back, in memory and (as a
    // newer generation, since the failed write may have reached the disk) on
    // disk, so the next record is written over this one, not after it. If
    // this write fails too, what the disk holds is unknown until the next
    // verification; reconciliation with the ledger settles it then.
    s.sb = { ...before, generation: s.sb.generation };
    try { commitSuperblock(); } catch { }
    throw error;
  }
  return { seq, pages: pagesNeeded, head: s.sb.walHead, tip: s.sb.walTip };
}

export function appendWalRecord(kind, actor, payload = {}) {
  return locked(() => writeWalFrame(buildWalFrame(kind, actor, payload)));
}

// Verification tells three situations apart, because they are not the same event:
//
//   - a record on disk that the superblock does not yet count: a crash between
//     the frame write and the superblock write. Rolling forward loses nothing.
//   - a broken frame past everything the superblock counts: a write that never
//     finished. Clearing it loses nothing that was ever committed.
//   - a broken frame INSIDE what the superblock counts: damage to committed
//     history. This is never repaired here. The result is not ok, nothing on
//     disk changes, and the caller must stop. Discarding the damaged tail is a
//     separate, explicit act (acceptLoss) that names how many records it costs,
//     and even then the call does not describe itself as a success.
export function verifyWal(options = {}) {
  // under the lock even when only looking: a record another system is in the
  // middle of writing must not be read as a crash or as damage
  // Looking does not need to make every writer wait. A look that finds nothing
  // wrong is the answer; one that finds something may only have caught another
  // system mid-write, so it is taken again under the lock before it is believed.
  if (options.repair === false) {
    try { const seen = verifyWalLocked(options, false); if (seen.ok) return seen; } catch { }
  }
  return locked(() => verifyWalLocked(options));
}

function verifyWalLocked({ repair = true, acceptLoss = false, fresh = false } = {}, underLock = true) {
  const s = refresh(ensureSlab(), underLock);
  // Sealed segments first. They cannot be repaired from anything here, so a
  // damaged or missing one is refused before the live region is touched.
  let rolloverPositionRestored = false;
  if (repair && underLock) rolloverPositionRestored = restoreRolloverPosition(s);
  let archives = verifySegments(s, { fresh });
  const newlyAcknowledged = [];
  if (repair && acceptLoss && underLock && !archives.ok && archives.errors.every((e) => e.acknowledgeable)) {
    // Exactly the segments a look lists, and no others: the list is complete
    // before anything is written off, and a fault that only shows up afterwards
    // is refused, not swept in.
    const listed = new Set(archives.errors.map((e) => e.segment));
    for (const fault of archives.errors) {
      if (newlyAcknowledged.some((a) => a.segment === fault.segment)) continue;
      newlyAcknowledged.push(...acknowledgeLostSegments(s, fault, listed));
    }
    archives = verifySegments(s, { fresh: true });
  }
  if (!archives.ok) {
    return {
      ok: false, action: "refused_archive_damaged", validRecords: 0, totalRecords: s.sb.walSeq, lostRecords: 0, lostIsLowerBound: false,
      segment: s.sb.segment, baseSeq: s.sb.baseSeq, sealedSegments: archives.segments, acknowledgedLostSegments: archives.lost, newlyAcknowledged,
      rolloverPositionRestored,
      scannedHead: s.sb.walHead, superblockSeq: s.sb.walSeq, superblockHead: s.sb.walHead, superblockCopies: s.copies, tip: s.sb.walTip,
      errors: archives.errors, warnings: archives.warnings ?? [], repaired: false, notCovered: [],
    };
  }
  let page = Number(layout.wal.start);
  const end = Number(layout.wal.start + layout.wal.count);
  const base = s.sb.baseSeq;
  let expectedSeq = base + 1;
  let prev = s.sb.basePrev;
  let valid = 0;
  const errors = [];

  while (page < end) {
    let first;
    try { first = readPage(s.fd, page); } catch { break; }
    if (first.readUInt32LE(0) !== WAL_MAGIC) break;
    const payloadLength = first.readUInt32LE(32);
    const frameBytes = Math.ceil((HEADER_SIZE + payloadLength) / NVME_PAGE) * NVME_PAGE;
    const pages = Math.floor(frameBytes / NVME_PAGE);
    const fail = (message) => { errors.push({ page, seq: first.readBigUInt64LE(8).toString(), message }); };
    if (!payloadLength && first.readUInt16LE(4) !== 1) { fail("empty payload length"); break; }
    if (payloadLength > MAX_WAL_PAYLOAD || page + pages > end) { fail("invalid or truncated frame length"); break; }
    const frame = readPage(s.fd, page, frameBytes);
    if (crc32c(frame.subarray(0, 104)) !== frame.readUInt32LE(104)) { fail("header crc mismatch"); break; }
    if (Number(frame.readBigUInt64LE(8)) !== expectedSeq) { fail("sequence gap"); break; }
    if (frame.subarray(40, 72).toString("hex") !== prev) { fail("chain tip mismatch"); break; }
    if (!verifySignature(frame.subarray(0, 104), frame.subarray(112, 176))) { fail("signature mismatch"); break; }
    if (sha256(frame.subarray(HEADER_SIZE, HEADER_SIZE + payloadLength)) !== frame.subarray(72, 104).toString("hex")) { fail("payload hash mismatch"); break; }
    prev = sha256(frame);
    page += pages;
    expectedSeq += 1;
    valid += 1;
  }

  const committedSeq = s.sb.walSeq - base; // records the superblock counts in this segment
  const committedHead = s.sb.walHead;
  const consistent = errors.length === 0 && valid === committedSeq && page === committedHead;
  // Only one superblock copy is valid: this index may be one record older than
  // the last one written. A real crash cannot produce that TOGETHER with a
  // broken frame at this head, because a frame is flushed before the superblock
  // that counts it is written. So a broken frame here is damage to a record
  // that was committed, and how many records followed it is not knowable.
  const fellBack = s.copies < 2;
  const damage = !consistent && (valid < committedSeq || (valid === committedSeq && fellBack && errors.length > 0));
  let action = "none";
  let lostRecords = 0;
  let repaired = false;
  const adopt = () => {
    s.sb.walSeq = base + valid;
    s.sb.walHead = page;
    s.sb.walTip = prev;
    commitSuperblock();
  };

  if (damage) {
    lostRecords = Math.max(1, committedSeq - valid);
    if (repair && acceptLoss) {
      // Clear the whole of the log after the last good record. A stale frame
      // left anywhere beyond it could later be read as the successor of a new
      // record, and where discarded history ended is not always known.
      writePage(s.fd, page, blank(end - page));
      adopt();
      action = "truncated_loss_accepted";
    } else {
      action = "refused_committed_damage";
    }
  } else if (!consistent && valid > committedSeq) {
    if (repair) {
      if (errors.length && page < end) writePage(s.fd, page, blank(1));
      adopt();
      repaired = true;
      action = "rolled_forward";
    } else {
      action = "needs_roll_forward";
    }
  } else if (!consistent) {
    if (repair) {
      if (page < end) writePage(s.fd, page, blank(1));
      adopt();
      repaired = true;
      action = "torn_tail_cleared";
    } else {
      action = "needs_tail_clear";
    }
  }
  // Once the log is known good, write both superblock copies again so a lost
  // copy does not stay lost.
  if (repair && fellBack && action !== "refused_committed_damage") {
    commitSuperblock();
    commitSuperblock();
    s.copies = 2;
  }

  return {
    ok: consistent || repaired,
    action,
    validRecords: valid,
    totalRecords: base + valid,
    segment: s.sb.segment,
    baseSeq: base,
    sealedSegments: archives.segments,
    acknowledgedLostSegments: archives.lost,
    newlyAcknowledged,
    rolloverPositionRestored,
    warnings: archives.warnings ?? [],
    lostRecords,
    lostIsLowerBound: damage && fellBack,
    scannedHead: page,
    superblockSeq: s.sb.walSeq,
    superblockHead: s.sb.walHead,
    superblockCopies: s.copies,
    tip: s.sb.walTip,
    errors,
    repaired,
    notCovered: [
      "someone who can write this home's files: the superblock's rollover position is protected by a checksum, not a signature, and the node's signing key is kept in the same home, so with file access history can be cut back at a segment boundary without detection. Detecting that needs the chain tip published outside this machine.",
      "a lost superblock copy together with a last record whose first page was wiped: the surviving index may be one record old, and a wiped page looks like the end of the log. For a ledger row, reconciliation with the ledger finds it. For a record with no ledger row (a kv.write or prefetch receipt) nothing does.",
    ],
  };
}

// Every committed record, in order, with its payload. Call verifyWal first:
// this reads what the superblock counts and does not re-check signatures.
function framesIn(read, startPage, firstSeq, count, slim = false) {
  const out = [];
  let page = startPage;
  for (let seq = firstSeq; seq < firstSeq + count; seq++) {
    let first;
    try { first = read(page, NVME_PAGE); } catch { break; }
    if (first.readUInt32LE(0) !== WAL_MAGIC) break;
    const payloadLength = first.readUInt32LE(32);
    const frameBytes = Math.ceil((HEADER_SIZE + payloadLength) / NVME_PAGE) * NVME_PAGE;
    const frame = frameBytes === NVME_PAGE ? first : read(page, frameBytes);
    let payload = null;
    try { payload = JSON.parse(frame.subarray(HEADER_SIZE, HEADER_SIZE + payloadLength).toString("utf8")); } catch { }
    // a caller matching records to ledger rows needs the names, not the contents
    if (slim && payload && typeof payload === "object") delete payload.payload;
    out.push({ walSeq: seq, payload });
    page += frameBytes / NVME_PAGE;
  }
  return out;
}

export function readWalRecords({ slim = false } = {}) {
  const s = refresh(ensureSlab());
  const out = [];
  for (const manifest of sealedManifests(s)) {
    if (manifest.lost) continue;
    let bytes;
    try { bytes = fs.readFileSync(segmentFile(manifest.segment, "bin")); } catch { continue; }
    out.push(...framesIn((page, n) => { if ((page * NVME_PAGE) + n > bytes.length) throw Error("past the end"); return bytes.subarray(page * NVME_PAGE, page * NVME_PAGE + n); }, 0, manifest.baseSeq + 1, manifest.lastSeq - manifest.baseSeq, slim));
  }
  out.push(...framesIn((page, n) => readPage(s.fd, page, n), Number(layout.wal.start), s.sb.baseSeq + 1, s.sb.walSeq - s.sb.baseSeq, slim));
  return out;
}

// ---- sealed segments ------------------------------------------------------
//
// When the log region fills, what it holds is sealed: copied to an archive
// file, described by a manifest signed with the node key, and the region is
// started again empty. Sequence numbers and the hash chain run straight
// through: the first record of a segment names the last record of the one
// before it. Each manifest also names the one before it. So the whole history
// is still one chain; only where its older parts are kept has changed.

const segmentFile = (segment, ext) => path.join(archiveDir, `segment-${String(segment).padStart(6, "0")}.${ext}`);
const manifestBody = ({ signature, ...body }) => body;
const manifestHash = (manifest) => sha256(canonical(manifestBody(manifest)));

function writeDurable(file, data) {
  mustHoldLock("a write to the log archive");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function signManifest(body) {
  return { ...body, signature: sign(Buffer.from(canonical(body))).toString("base64") };
}

// null when there is no such file or what is there is not a manifest. Any other
// failure to read is thrown: a file that could not be read this once is not a
// file that is gone.
function readManifest(segment) {
  let text;
  try { text = fs.readFileSync(segmentFile(segment, "json"), "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  try { const m = JSON.parse(text); return m && typeof m === "object" ? m : null; } catch { return null; }
}

function mustHoldLock(what) {
  if (!holdsLock()) throw Object.assign(Error(`${what} was attempted without the home's write lock`), { code: "SLAB_WRITE_UNLOCKED" });
}

// manifests of the segments the superblock says were sealed (a manifest for a
// later number is left over from a rotation that never reached its commit)
function sealedManifests(s) {
  const out = [];
  for (let n = 0; n < s.sb.segment; n++) { const m = readManifest(n); if (m) out.push(m); }
  return out;
}

export function listLogSegments() {
  return locked(() => sealedManifests(refresh(ensureSlab())));
}

const hashCache = new Map();
// null when the file is not there; any other failure to read is thrown: a file
// that could not be read this once is not a file that is gone
function archiveSha256(segment, fresh) {
  const file = segmentFile(segment, "bin");
  let stat;
  try { stat = fs.statSync(file); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = hashCache.get(segment);
  if (!fresh && cached?.stamp === stamp) return cached.hash;
  const hash = sha256(fs.readFileSync(file));
  hashCache.set(segment, { stamp, hash });
  return hash;
}

function manifestSigned(m) {
  try { return Boolean(m) && verifySignature(Buffer.from(canonical(manifestBody(m))), Buffer.from(String(m.signature), "base64")); }
  catch { return false; }
}

// Each error says whether it is a LOSS (the bytes or their description are
// gone or cannot be trusted: the owner may acknowledge that) or something else
// (a file that could not be read just now, a slab that has gone back in time,
// segments that do not connect), which acknowledging would only paper over.
//
// After a loss, checking goes on with the next segment that can still describe
// itself, so that one look lists EVERY segment that would have to be written
// off. Nothing is found out only after the owner has said yes.
function verifySegments(s, { fresh = false } = {}) {
  const errors = [];
  const lost = [];
  let prevManifest = null;
  let expectedBase = 0;
  let expectedPrev = ZERO;
  let resync = false; // the segment before this one was a loss: take this one's start on its own word
  for (let n = 0; n < s.sb.segment; n++) {
    const fail = (message, acknowledgeable) => { errors.push({ segment: n, message, acknowledgeable }); };
    let m;
    try { m = readManifest(n); }
    catch (error) { fail(`manifest unreadable just now (${error?.code || error?.message}); nothing is concluded from that`, false); break; }
    const loss = (message) => { fail(message, true); resync = true; prevManifest = null; };
    if (!m) { loss("manifest missing or not a manifest"); continue; }
    if (!manifestSigned(m)) { loss("manifest signature mismatch"); continue; }
    if (m.schema !== SEGMENT_SCHEMA || m.segment !== n) { loss("manifest is for a different segment"); continue; }
    if (!(m.lastSeq >= m.baseSeq)) { fail("manifest range is not valid", false); break; }
    if (resync) {
      if (!(m.baseSeq >= expectedBase)) { fail("segment does not continue the one before it", false); break; }
    } else {
      if (m.baseSeq !== expectedBase || m.basePrev !== expectedPrev) { fail("segment does not continue the one before it", false); break; }
      // a "lost" marker stands in for the manifest it replaced, by that manifest's hash
      const expectedLink = prevManifest ? (prevManifest.lost ? [manifestHash(prevManifest), prevManifest.replacesManifestHash] : [manifestHash(prevManifest)]) : [ZERO];
      if (!expectedLink.includes(m.previousManifestHash)) { fail("manifest chain mismatch", false); break; }
    }
    resync = false;
    prevManifest = m;
    expectedBase = m.lastSeq;
    expectedPrev = m.tip;
    if (m.lost) { lost.push(n); continue; }
    let hash;
    try { hash = archiveSha256(n, fresh); }
    catch (error) { fail(`archive file unreadable just now (${error?.code || error?.message}); nothing is concluded from that`, false); break; }
    if (hash === null) { fail("archive file missing", true); continue; }
    if (hash !== m.bytesSha256) { fail("archive content hash mismatch", true); continue; }
  }
  const stopped = errors.some((e) => !e.acknowledgeable);
  if (!stopped && !resync && (expectedBase !== s.sb.baseSeq || expectedPrev !== s.sb.basePrev))
    errors.push({ segment: Math.max(0, s.sb.segment - 1), message: "the live segment does not continue the last sealed one", acknowledgeable: false });
  if (!stopped) {
    const older = slabOlderThanArchive(s);
    if (older) errors.push({ segment: older.segment, message: older.message, acknowledgeable: false, remedy: older.remedy });
  }
  return { ok: errors.length === 0, segments: s.sb.segment, lost, errors, warnings: archiveWarnings(s) };
}

// Files in the archive folder for a segment the superblock has not sealed.
//
// For a number BEYOND the current segment, a validly signed manifest means
// this node sealed that segment and the slab has since gone back in time (it
// was restored from an older copy, or rewritten). That is refused: those
// files may be the only copy of records the slab no longer has.
//
// Files for the CURRENT number are what a rotation leaves when it stops
// before its commit point. They are never a reason to refuse: whatever is in
// them, the slab is the record of this segment. They are reported as
// warnings, and set aside (never overwritten, never deleted) when the segment
// is sealed. An earlier version tried to tell innocent leftovers from others
// by their content and refused the rest; that hid real damage behind the
// wrong message, and could still overwrite the only copy of some records.
//
// Anything that is not a validly signed manifest (an unrelated file, a broken
// copy) proves nothing about the slab and is only a warning.
function archiveEntries(s) {
  let names = [];
  try { names = fs.readdirSync(archiveDir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const match = /^segment-(\d{6})\.(bin|json)$/.exec(name);
    if (match && Number(match[1]) >= s.sb.segment) out.push({ name, segment: Number(match[1]), ext: match[2] });
  }
  return out.sort((x, y) => x.segment - y.segment || x.ext.localeCompare(y.ext));
}

function signedManifestFor(n) {
  let m = null;
  try { m = readManifest(n); } catch { return null; }
  return manifestSigned(m) && m.schema === SEGMENT_SCHEMA && m.segment === n ? m : null;
}

function slabOlderThanArchive(s) {
  for (const entry of archiveEntries(s)) {
    if (entry.segment <= s.sb.segment || entry.ext !== "json") continue;
    if (!signedManifestFor(entry.segment)) continue;
    return {
      segment: entry.segment,
      message: `the slab is older than its archive: this node sealed segment ${entry.segment}, and the slab is only at segment ${s.sb.segment}`,
      remedy: "Restore the current slab file from a copy. If the slab is the copy you mean to keep, move the archive files for the later segments out of the log-archive folder first; nothing is deleted automatically.",
    };
  }
  return null;
}

function archiveWarnings(s) {
  const warnings = [];
  for (const entry of archiveEntries(s)) {
    if (entry.segment === s.sb.segment) warnings.push(`${entry.name} is left from a rotation that did not finish; it will be set aside, not overwritten, when this segment is sealed`);
    else if (entry.ext === "json" && !signedManifestFor(entry.segment)) warnings.push(`${entry.name} is not a manifest signed by this node; it is ignored`);
    else if (entry.ext === "bin" && !signedManifestFor(entry.segment)) warnings.push(`${entry.name} has no signed manifest; it is ignored`);
  }
  return warnings;
}

// Leftovers for the current number are moved aside before a new seal writes
// files under that name: renamed, never deleted.
function setAsideLeftovers(n) {
  const stamp = Date.now();
  for (const ext of ["bin", "json"]) {
    const file = segmentFile(n, ext);
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.superseded-${stamp}`);
  }
  hashCache.delete(n);
}

// Code from before rollover existed keeps the sequence and the chain when it
// appends, but writes zeros where the rollover position is kept. The position
// is recoverable: the first record in the live region says which record it
// follows, and exactly one sealed segment ends with that record.
function restoreRolloverPosition(s) {
  if (s.sb.segment !== 0 || s.sb.baseSeq !== 0) return false;
  let first;
  try { first = readPage(s.fd, layout.wal.start); } catch { return false; }
  if (first.readUInt32LE(0) !== WAL_MAGIC) return false;
  // the record this relies on must be a real one: its own checksum and the node's signature
  if (crc32c(first.subarray(0, 104)) !== first.readUInt32LE(104)) return false;
  if (!verifySignature(first.subarray(0, 104), first.subarray(112, 176))) return false;
  const seq = Number(first.readBigUInt64LE(8));
  const prev = first.subarray(40, 72).toString("hex");
  if (seq <= 1) return false;
  for (let n = 0; ; n++) {
    let m = null;
    try { m = readManifest(n); } catch { return false; }
    if (!m || !manifestSigned(m) || m.segment !== n) return false;
    if (m.lastSeq === seq - 1 && m.tip === prev) {
      // only if nothing sealed lies beyond it: otherwise the slab is older than
      // its archive, and moving the position would hide that
      let beyond = false;
      try { beyond = fs.readdirSync(archiveDir).some((name) => { const x = /^segment-(\d{6})\.json$/.exec(name); return x && Number(x[1]) > n && signedManifestFor(Number(x[1])); }); } catch { }
      if (beyond) return false;
      s.sb.segment = n + 1;
      s.sb.baseSeq = m.lastSeq;
      s.sb.basePrev = m.tip;
      commitSuperblock();
      return true;
    }
    if (m.lastSeq >= seq) return false;
  }
}

function finishRotation(s) {
  writePage(s.fd, layout.wal.start, blank(layout.wal.count));
  s.sb.rotating = false;
  commitSuperblock();
}

// The steps, each durable before the next begins:
//   1. the archive file           (nothing refers to it yet)
//   2. its signed manifest        (still nothing refers to it)
//   3. the superblock: next segment, starting where this one ended, marked
//      "rotating". THIS IS THE COMMIT POINT.
//   4. the log region is cleared
//   5. the superblock, no longer marked
// A stop before 3 leaves the old segment exactly as it was, plus files that
// the next attempt sets aside (renamed, not overwritten). A stop after 3 is finished
// by whichever system next touches the slab, under the lock.
function rotate(s) {
  const start = Number(layout.wal.start);
  const pages = s.sb.walHead - start;
  if (pages <= 0) return null;
  // never seal while the slab is behind its own archive
  const older = slabOlderThanArchive(s);
  if (older) throw Object.assign(Error(`refusing to seal: ${older.message}. ${older.remedy}`), { code: "SLAB_OLDER_THAN_ARCHIVE" });
  const bytes = readPage(s.fd, start, pages * NVME_PAGE);
  const previous = s.sb.segment > 0 ? readManifest(s.sb.segment - 1) : null;
  if (s.sb.segment > 0 && !previous) throw Error(`the manifest of segment ${s.sb.segment - 1} is missing`);
  const manifest = signManifest({
    schema: SEGMENT_SCHEMA,
    segment: s.sb.segment,
    baseSeq: s.sb.baseSeq,
    basePrev: s.sb.basePrev,
    lastSeq: s.sb.walSeq,
    tip: s.sb.walTip,
    records: s.sb.walSeq - s.sb.baseSeq,
    pages,
    bytesSha256: sha256(bytes),
    previousManifestHash: previous ? manifestHash(previous) : ZERO,
    sealedAt: new Date().toISOString(),
  });
  // whatever an unfinished earlier attempt left under this name is kept, renamed
  setAsideLeftovers(manifest.segment);
  writeDurable(segmentFile(manifest.segment, "bin"), bytes);
  writeDurable(segmentFile(manifest.segment, "json"), JSON.stringify(manifest, null, 2));
  hashCache.delete(manifest.segment);
  const before = { ...s.sb };
  try {
    s.sb.segment += 1;
    s.sb.baseSeq = s.sb.walSeq;
    s.sb.basePrev = s.sb.walTip;
    s.sb.walHead = start;
    s.sb.rotating = true;
    commitSuperblock();
  } catch (error) {
    // whether the commit reached the disk is not known; the next refresh reads
    // the disk and either finds the old segment or finishes the rotation
    s.sb = before;
    throw error;
  }
  finishRotation(s);
  return manifest;
}

// Seal the current segment now. Returns its manifest, or null if it is empty.
export function rotateLog() {
  return locked(() => rotate(refresh(ensureSlab())));
}

// An archive that is gone cannot be rebuilt from anything in this system. The
// owner can acknowledge that. A signed marker that says "lost" takes the
// manifest's place and carries the same position in the chain, so later
// segments still connect; the damaged files are set aside, not deleted.
//
// Nothing else is rewritten. In particular no other manifest is re-signed: a
// marker records the hash of the manifest it replaces, and the next manifest's
// link to that hash is accepted through the marker. So acknowledging one loss
// cannot put the node's signature on anything it did not check.
//
// Where the lost segment ended is taken from its own manifest only if that
// manifest is still validly signed and is the right one. Otherwise it is taken
// from the next thing that can be trusted: the next validly signed manifest
// that says where IT starts, or the superblock. Every segment between is
// unverifiable too, and is marked lost with it.
function acknowledgeLostSegments(s, fault, listed = new Set([fault.segment])) {
  const n = fault.segment;
  const before = n > 0 ? readManifest(n - 1) : null; // the segment before the first listed fault verified
  const own = readManifest(n);
  const ownTrusted = manifestSigned(own) && own.schema === SEGMENT_SCHEMA && own.segment === n
    && own.baseSeq === (before ? before.lastSeq : 0) && own.basePrev === (before ? before.tip : ZERO) && own.lastSeq >= own.baseSeq;
  let anchor = s.sb.segment; // the first segment after n whose start can be trusted
  let end = { lastSeq: s.sb.baseSeq, tip: s.sb.basePrev, replaces: null };
  if (ownTrusted) {
    anchor = n + 1;
    end = { lastSeq: own.lastSeq, tip: own.tip, replaces: manifestHash(own) };
  } else {
    for (let k = n + 1; k < s.sb.segment; k++) {
      const m = readManifest(k);
      if (manifestSigned(m) && m.schema === SEGMENT_SCHEMA && m.segment === k) {
        anchor = k;
        end = { lastSeq: m.baseSeq, tip: m.basePrev, replaces: m.previousManifestHash };
        break;
      }
    }
  }
  // never beyond what the look listed for the owner before they accepted
  for (let k = n; k < anchor; k++) if (!listed.has(k)) throw Object.assign(Error(`segment ${k} would be written off but was not listed as lost`), { code: "LOG_ARCHIVE_DAMAGED" });
  mustHoldLock("acknowledging a lost segment");
  const stamp = Date.now();
  const done = [];
  let previous = before;
  for (let k = n; k < anchor; k++) {
    const last = k === anchor - 1;
    const marker = signManifest({
      schema: SEGMENT_SCHEMA,
      segment: k,
      baseSeq: k === n ? (before ? before.lastSeq : 0) : end.lastSeq,
      basePrev: k === n ? (before ? before.tip : ZERO) : end.tip,
      lastSeq: end.lastSeq,
      tip: end.tip,
      lost: true,
      reason: k === n ? fault.message : `unverifiable: no trusted manifest between segment ${n} and segment ${anchor}`,
      replacesManifestHash: last ? end.replaces : null,
      previousManifestHash: previous ? manifestHash(previous) : ZERO,
      acknowledgedAt: new Date().toISOString(),
    });
    // the damaged files are set aside first, under a name nothing reads
    for (const ext of ["bin", "json"]) {
      try { fs.renameSync(segmentFile(k, ext), `${segmentFile(k, ext)}.damaged-${stamp}`); } catch { }
    }
    hashCache.delete(k);
    writeDurable(segmentFile(k, "json"), JSON.stringify(marker, null, 2));
    done.push({ segment: k, reason: marker.reason, baseSeq: marker.baseSeq, lastSeq: marker.lastSeq });
    previous = marker;
  }
  return done;
}

// Checks that the mirror record for a ledger entry can be written, without
// writing it. Throws LOG_FULL or LOG_RECORD_TOO_LARGE if it cannot.
export function prepareLedgerMirror(entry, extra = {}) {
  const built = buildWalFrame("logical-ledger", entry.actor || "kernel", { ...ledgerMirrorPayload(entry), ...extra });
  return { commit: () => writeWalFrame(built) };
}

function ledgerMirrorPayload(entry) {
  return {
    schema: "agentic-os.logical-ledger-mirror/1",
    logicalSeq: entry.seq,
    logicalHash: entry.hash,
    // the row this one was built on: lets reconciliation tell an append that
    // never finished (its parent exists) from rows removed from the ledger
    prev: entry.prev,
    kind: entry.kind,
    at: entry.at,
    payloadHash: entry.payloadHash,
    payload: entry.payload,
  };
}

export function mirrorLedgerEntry(entry) {
  return prepareLedgerMirror(entry).commit();
}

export function nvmeStatus() {
  const s = refresh(ensureSlab());
  const verification = verifyWal({ repair: false });
  return {
    schema: "agentic-os.nvme-status/1",
    implementation: "file-backed 4 KiB slab plane; host emulation of the target NVMe design",
    nativeNvme: false,
    ioUring: false,
    file: slabPath,
    pageBytes: NVME_PAGE,
    bytes: SLAB_PAGES * NVME_PAGE,
    layout: slabLayout(),
    generation: s.sb.generation,
    wal: verification,
    kvRing: {
      cursor: s.sb.kvCursor,
      slotBytes: KV_SLOT_BYTES,
      slots: Number(layout.kvRing.count) / KV_SLOT_PAGES,
    },
    prefetch: { operations: s.sb.prefetchOps, residentPages: prefetchCache.size },
    limitations: [
      "This is a real file-backed 4 KiB slab/WAL/KV ring in the local runtime, not a raw NVMe namespace driver.",
      "Node.js does not expose O_DIRECT, mmap, or io_uring here; prefetch means explicit page-aligned reads into a small resident page cache.",
      "No Qwen/llama.cpp weight offload is integrated yet.",
    ],
  };
}

export function kvWrite(data, actor = "operator") {
  assertNoSecrets(data, "KV payload");
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  if (!bytes.length) throw Error("KV payload required");
  if (bytes.length > KV_SLOT_BYTES - 64) throw Error("KV payload exceeds one 256 KiB ring slot");
  return locked(() => {
  const s = refresh(ensureSlab());
  const slots = Number(layout.kvRing.count) / KV_SLOT_PAGES;
  const slot = s.sb.kvCursor % slots;
  const startPage = Number(layout.kvRing.start) + slot * KV_SLOT_PAGES;
  const frameBytes = Math.ceil((64 + bytes.length) / NVME_PAGE) * NVME_PAGE;
  const frame = Buffer.alloc(frameBytes);
  frame.writeUInt32LE(KV_MAGIC, 0);
  frame.writeUInt32LE(bytes.length, 4);
  Buffer.from(sha256(bytes), "hex").copy(frame, 8);
  bytes.copy(frame, 64);
  writePage(s.fd, startPage, frame);
  s.sb.kvCursor += 1;
  commitSuperblock();
  const receipt = appendWalRecord("kv.write", actor, { slot, startPage, bytes: bytes.length, hash: sha256(bytes) });
  return { slot, startPage, bytes: bytes.length, hash: sha256(bytes), walSeq: receipt.seq };
  });
}

export function kvRead(slot) {
  const s = refresh(ensureSlab());
  slot = Number(slot);
  const slots = Number(layout.kvRing.count) / KV_SLOT_PAGES;
  if (!Number.isInteger(slot) || slot < 0 || slot >= slots) throw Error("KV slot out of range");
  const startPage = Number(layout.kvRing.start) + slot * KV_SLOT_PAGES;
  const first = readPage(s.fd, startPage);
  if (first.readUInt32LE(0) !== KV_MAGIC) return null;
  const length = first.readUInt32LE(4);
  if (length > KV_SLOT_BYTES - 64) throw Error("Corrupt KV slot length");
  const bytesNeeded = 64 + length;
  const frame = readPage(s.fd, startPage, Math.ceil(bytesNeeded / NVME_PAGE) * NVME_PAGE);
  const payload = frame.subarray(64, bytesNeeded);
  const hash = sha256(payload);
  if (hash !== frame.subarray(8, 40).toString("hex")) throw Error("KV payload hash mismatch");
  return { slot, startPage, bytes: length, hash, content: payload.toString("utf8") };
}

export function prefetchWeights({ offset = 0, pages = 4, actor = "operator" } = {}) {
  return locked(() => {
  const s = refresh(ensureSlab());
  offset = Number(offset);
  pages = Number(pages);
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(pages) || pages < 1 || pages > 64) throw Error("Invalid prefetch offset/pages");
  if (offset + pages > Number(layout.weights.count)) throw Error("Prefetch outside weights slab");
  let bytesRead = 0;
  for (let index = 0; index < pages; index++) {
    const page = Number(layout.weights.start) + offset + index;
    prefetchCache.set(page, readPage(s.fd, page));
    bytesRead += NVME_PAGE;
    if (prefetchCache.size > 256) prefetchCache.delete(prefetchCache.keys().next().value);
  }
  s.sb.prefetchOps += 1;
  commitSuperblock();
  appendWalRecord("prefetch", actor, { offset, pages, bytesRead, residentPages: prefetchCache.size });
  return { offset, pages, bytesRead, residentPages: prefetchCache.size, operations: s.sb.prefetchOps };
  });
}
