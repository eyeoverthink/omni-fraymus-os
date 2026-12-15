import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-nvme-test-"));
const { nvmeStatus, kvWrite, kvRead, prefetchWeights, verifyWal, slabPath, NVME_PAGE } = await import("../../core/nvme.mjs");

test("NVMe slab plane exposes honest layout, verified WAL, and page telemetry", () => {
  const status = nvmeStatus();
  assert.equal(status.pageBytes, 4096);
  assert.equal(status.nativeNvme, false);
  assert.equal(status.wal.ok, true);
  assert.equal(status.layout.weights.pages, 1024);
  assert.equal(status.layout.kvRing.pages, 1024);
  assert.ok(status.limitations.some((x) => x.includes("not a raw NVMe namespace")));
});

test("KV ring writes and reads hash-verified paged payloads", () => {
  const written = kvWrite("agent context checkpoint: hello", "test-agent");
  assert.equal(written.slot, 0);
  const read = kvRead(written.slot);
  assert.equal(read.content, "agent context checkpoint: hello");
  assert.equal(read.hash, written.hash);
  assert.equal(nvmeStatus().kvRing.cursor, 1);
});

test("weights prefetch performs page-aligned reads and records telemetry", () => {
  const before = nvmeStatus().prefetch.operations;
  const result = prefetchWeights({ offset: 0, pages: 2 });
  assert.equal(result.bytesRead, 8192);
  assert.equal(result.operations, before + 1);
  assert.ok(result.residentPages >= 2);
});

test("binary WAL detects and repairs a torn trailing frame", () => {
  const before = nvmeStatus().wal;
  assert.equal(before.ok, true);
  const garbage = Buffer.alloc(NVME_PAGE);
  garbage.writeUInt32LE(0x314c5741, 0);
  garbage.writeBigUInt64LE(BigInt(before.superblockSeq + 1), 8);
  const fd = fs.openSync(slabPath, "r+");
  fs.writeSync(fd, garbage, 0, NVME_PAGE, before.superblockHead * NVME_PAGE);
  fs.closeSync(fd);
  const repaired = verifyWal({ repair: true });
  assert.equal(repaired.repaired, true);
  assert.ok(repaired.errors.length > 0);
  assert.equal(nvmeStatus().wal.ok, true);
});
