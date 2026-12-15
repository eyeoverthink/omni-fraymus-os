// two-systems.test.mjs — more than one system on the same home, writing at
// the same time. The HTTP server and the MCP gateway are separate processes
// and may share a home, so this is an ordinary way to run, not an edge case.
//
// the claims under test:
//   1. a system writing ledger rows and a system writing KV records never
//      overwrite each other: every record either system was told it wrote is
//      there, and the ledger and its mirror agree
//   2. a system reconciling while another writes changes nothing: it never
//      mistakes a record the other is in the middle of writing for a fault
//   3. a system can boot while another is writing, and the home still boots
//      afterwards
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-two-systems-test-"));

const { append, verify, reconcileMirror } = await import("../../core/ledger.mjs");
const { verifyWal } = await import("../../core/nvme.mjs");
const { get } = await import("../../core/store.mjs");

const helper = path.resolve(import.meta.dirname, "helpers", "hammer.mjs");
const system = (mode, ms) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [helper, mode, String(ms)], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("error", reject);
  child.on("exit", (code) => {
    try { resolve({ code, ...JSON.parse(out.trim().split("\n").at(-1)) }); }
    catch { reject(Error(`system ${mode} exited ${code} without a report: ${err.slice(0, 500)}`)); }
  });
});
const rows = () => get("SELECT count(*) n FROM ledger").n;
const inStep = () => {
  const wal = verifyWal({ repair: false });
  const mirror = reconcileMirror({ repair: false });
  assert.equal(wal.ok, true, `the log verifies: ${JSON.stringify(wal.errors)}`);
  assert.equal(mirror.ok, true, `ledger and mirror agree: missing ${mirror.missing.length}, orphans ${mirror.orphans.length}`);
  assert.equal(verify().ok, true);
  return wal;
};

append("test.first", "operator", {});

test("a ledger writer and a KV writer on one home lose nothing", async () => {
  const before = { rows: rows(), records: verifyWal({ repair: false }).validRecords };
  const [a, b] = await Promise.all([system("ledger", 4000), system("kv", 4000)]);
  assert.deepEqual(a.errors, {}, "the ledger writer saw no errors");
  assert.deepEqual(b.errors, {}, "the KV writer saw no errors");
  assert.ok(a.ok >= 1 && b.ok >= 1, `both made progress (${a.ok} rows, ${b.ok} KV writes)`);
  const wal = inStep();
  assert.equal(rows(), before.rows + a.ok, "every row the writer was told it wrote exists");
  assert.equal(wal.validRecords, before.records + a.ok + b.ok, "every record either system wrote is in the log");
});

test("reconciling while another system writes changes nothing", async () => {
  const [writer, checker] = await Promise.all([system("ledger", 4000), system("reconcile", 4000)]);
  assert.deepEqual(writer.errors, {});
  assert.deepEqual(checker.errors, {});
  assert.deepEqual(Object.keys(checker.actions), ["none"], `reconcile found nothing to do, every time (${JSON.stringify(checker.actions)})`);
  assert.ok(checker.ok >= 1 && writer.ok >= 1, `both made progress (${writer.ok} rows, ${checker.ok} checks)`);
  inStep();
});

test("a system can boot while another is writing, and the home still boots afterwards", async () => {
  const writing = system("ledger", 6000);
  const boots = [];
  for (let i = 0; i < 3; i++) boots.push(await system("boot", 0));
  const writer = await writing;
  assert.deepEqual(writer.errors, {});
  for (const boot of boots) assert.equal(boot.code === 0 && boot.ok, 1, `boot during writing succeeded: ${JSON.stringify(boot)}`);
  inStep();
  const after = await system("boot", 0);
  assert.equal(after.ok, 1, `boot afterwards: ${JSON.stringify(after)}`);
});
