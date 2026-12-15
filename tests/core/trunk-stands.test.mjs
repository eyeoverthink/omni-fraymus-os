// trunk-stands.test.mjs — the trunk meets its own stated principles.
//
// the claims under test:
//   1. the system loads on a machine without the sibling hdc-gate package, and
//      the one operation that needs it says so plainly
//   2. an agent with no tool list has no tools (deny by default)
//   3. importing an agent card can never raise privilege: it passes the same
//      check as registration
//   4. a process left "running" by a system that stopped is closed at boot,
//      never left stuck, and a process this system is running is untouched
//   5. evidence records the storage figures the storage plane actually reports
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-trunk-test-"));

const { callApproved } = await import("./helpers/approve.mjs");
const { callTool } = await import("../../core/kernel.mjs");
await import("../../core/tools.mjs");
const { run, get } = await import("../../core/store.mjs");
const { list: ledgerList } = await import("../../core/ledger.mjs");
const hdc = await import("../../core/hdcops.mjs");

const operator = { actor: "operator" };
const register = (agent) => callTool("agent_register", { agent }, operator);

test("the system loads without hdc-gate, and hdc-classify names what is missing", () => {
  assert.equal(typeof hdc.hdcAvailable(), "boolean");
  if (hdc.hdcAvailable()) return; // the package is present on this machine: nothing to refuse
  const canonicalize = (v) => Array.isArray(v) ? "[" + v.map(canonicalize).join(",") + "]"
    : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}"
    : JSON.stringify(v);
  const body = { format: "organism-seed/1", training: { a: ["one"], b: ["two"] }, manifest: { seats: 2 } };
  const seed = { ...body, manifest: { ...body.manifest, hash: createHash("sha256").update(canonicalize(body)).digest("hex") } };
  const seedPath = path.join(process.env.AGENTIC_OS_HOME, "seed.json");
  fs.writeFileSync(seedPath, JSON.stringify(seed));
  assert.throws(() => hdc.hdcClassify("anything", seedPath), (e) => e.code === "HDC_GATE_UNAVAILABLE" && /not installed/.test(e.message));
});

test("an agent with no tool list has no tools", async () => {
  await register({ id: "no-list", role: "has no defaultTools at all" });
  await register({ id: "empty-list", role: "has an empty defaultTools", defaultTools: [] });
  await register({ id: "one-tool", role: "may read status only", defaultTools: ["os_status"] });
  for (const actor of ["no-list", "empty-list"]) {
    await assert.rejects(callTool("os_status", {}, { actor }), (e) => e.code === "tool/capability-denied", `${actor} must be denied`);
  }
  assert.equal((await callTool("os_status", {}, { actor: "one-tool" })).ok, true);
  await assert.rejects(callTool("agent_list", {}, { actor: "one-tool" }), (e) => e.code === "tool/capability-denied");
  await assert.rejects(callTool("os_status", {}, { actor: "never-registered" }), (e) => e.code === "tool/capability-denied");
  const denied = ledgerList({ kind: "tool.denied", limit: 10 });
  assert.ok(denied.some((row) => row.actor === "no-list"), "the refusal is on the ledger");
});

test("importing an agent card cannot raise privilege", async () => {
  await register({ id: "importer", role: "may import cards and read status", defaultTools: ["agent_card_import", "os_status"] });
  const card = (fields) => ({ schema: "agentic-os.agent-card/1", version: "1.0.0", role: "card", ...fields });

  // its own id, with a wider tool list than it holds
  await assert.rejects(
    callApproved(callTool, "agent_card_import", { card: card({ id: "importer", defaultTools: ["agent_card_import", "os_status", "memory_write", "process_submit"] }) }, { actor: "importer" }),
    /cannot change its own defaultTools/,
  );
  // another agent's id
  await assert.rejects(
    callApproved(callTool, "agent_card_import", { card: card({ id: "someone-else", defaultTools: ["memory_write"] }) }, { actor: "importer" }),
    /cannot register or update someone-else/,
  );
  const after = JSON.parse(get("SELECT body FROM agents WHERE id=?", "importer").body);
  assert.deepEqual(after.defaultTools, ["agent_card_import", "os_status"], "the importer's grants are unchanged");
  assert.equal(get("SELECT id FROM agents WHERE id=?", "someone-else"), undefined, "no agent was created");
  await assert.rejects(callTool("memory_write", { kind: "note", content: "x" }, { actor: "importer" }), (e) => e.code === "tool/capability-denied");

  // the operator still can
  const ok = await callTool("agent_card_import", { card: card({ id: "by-operator", defaultTools: ["os_status"] }) }, operator);
  assert.equal(ok.result.agent.id, "by-operator");
});

test("a process left running by a stopped system is closed; one owned by a live system is untouched", async () => {
  const { recoverProcesses, getProcess } = await import("../../core/scheduler.mjs");
  const { kvSet } = await import("../../core/store.mjs");
  const insert = (id, trace) => run(
    "INSERT INTO processes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    id, "baremetal-guide", "custom", "{}", "running", 50, new Date().toISOString(), new Date().toISOString(), null, null, null, JSON.stringify(trace),
  );
  insert("left-by-dead-system", [{ event: "queued" }, { event: "started", instance: "a-system-that-stopped" }]);
  insert("left-with-no-owner", [{ event: "queued" }, { event: "started" }]);
  insert("owned-by-live-system", [{ event: "queued" }, { event: "started", instance: "a-live-system" }]);
  kvSet("system-lease:a-live-system", { pid: 0, at: Date.now() });

  const report = recoverProcesses();
  assert.deepEqual([...report.interrupted].sort(), ["left-by-dead-system", "left-with-no-owner"]);
  for (const id of ["left-by-dead-system", "left-with-no-owner"]) {
    const p = getProcess(id);
    assert.equal(p.status, "failed", `${id} is not left running`);
    assert.match(p.error, /interrupted/);
    assert.ok(p.finished);
    assert.equal(p.trace.at(-1).event, "interrupted");
  }
  assert.equal(getProcess("owned-by-live-system").status, "running", "another live system's process is not touched");
  const entries = ledgerList({ kind: "process.interrupted", limit: 10 });
  assert.deepEqual(entries.map((e) => e.payload.id).sort(), ["left-by-dead-system", "left-with-no-owner"], "each closure is on the ledger, by id");
  assert.deepEqual(recoverProcesses().interrupted, [], "running it again changes nothing");
  run("UPDATE processes SET status='failed' WHERE id='owned-by-live-system'");
});

test("a process that runs is on the ledger from submission to completion", async () => {
  const { submitProcess, waitForProcess } = await import("../../core/scheduler.mjs");
  const submitted = submitProcess({ kind: "custom", payload: { note: "recorded end to end" } });
  const done = await waitForProcess(submitted.id, 5000);
  assert.equal(done.status, "completed");
  const kinds = ledgerList({ limit: 50 }).filter((e) => e.payload.id === submitted.id).map((e) => e.kind).reverse();
  assert.deepEqual(kinds, ["process.submit", "process.start", "process.complete"]);
});

test("evidence records the storage figures the storage plane reports", async () => {
  const { captureEvidence } = await import("../../core/evidence.mjs");
  const { evidence } = captureEvidence({ phase: "trunk-stands-test", title: "storage figures", claims: [] });
  const n = evidence.runtime.nvme;
  assert.equal(n.slabBytes, 8192 * 4096);
  assert.equal(n.weightsBytes, 1024 * 4096);
  assert.equal(n.kvSlots, 16);
  assert.equal(typeof n.residentPages, "number");
  assert.equal(n.wal.ok, true);
});
