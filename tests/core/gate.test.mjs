// gate.test.mjs — every agent's tool call passes one gate (core/gate.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "omni-gate-test-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "omni-gate-ws-"));

const { callTool, defineOSTool } = await import("../../core/kernel.mjs");
await import("../../core/tools.mjs");
const { t } = await import("../../core/schema.mjs");
const { decideApproval } = await import("../../core/approvals.mjs");
const { registerAgent } = await import("../../core/agents.mjs");
const { addGrant, revokeGrant } = await import("../../core/gate.mjs");
const { list } = await import("../../core/ledger.mjs");
const { run } = await import("../../core/store.mjs");

const ran = [];
defineOSTool({ name: "run_shell", effect: "write", inputSchema: t.object({ command: t.string({ max: 1000 }) }), execute: async ({ command }) => { ran.push(command); return { exitCode: 0 }; } });
defineOSTool({ name: "note_read", effect: "read", inputSchema: t.object({ path: t.string({ max: 200 }) }), execute: async ({ path: p }) => ({ read: p }) });
defineOSTool({ name: "note_write", effect: "write", inputSchema: t.object({ path: t.string({ max: 200 }), text: t.string({ max: 200 }) }), execute: async (a) => ({ wrote: a.path }) });
defineOSTool({ name: "send_money", effect: "external", floor: "spend", inputSchema: t.object({ amount: t.number() }), execute: async () => ({ sent: true }) });

const tools = ["run_shell", "note_read", "note_write", "send_money", "approval_request"];
const agent = (id, mode) => registerAgent({ id, role: "test agent", mode, workspace: WS, defaultTools: tools });
const levelUp = (id, verified) => { for (let i = 0; i < verified; i++) run("INSERT INTO adjudications VALUES(?,?,?,?,?,?)", `${id}-${i}-${Math.random()}`, id, "test", "VERIFIED", "{}", Date.now() + i); };
const waits = (p) => assert.rejects(p, (e) => e.code === "tool/approval-required" && typeof e.approvalId === "string");

test("the owner is not gated; an agent's write waits, a read runs", async () => {
  agent("asker", "ask");
  assert.equal((await callTool("note_write", { path: "a", text: "x" }, { actor: "operator" })).ok, true);
  assert.equal((await callTool("note_read", { path: "a" }, { actor: "asker" })).ok, true);
  await waits(callTool("note_write", { path: "a", text: "x" }, { actor: "asker" }));
  const paused = list({ kind: "tool.paused", limit: 1 })[0];
  assert.equal(paused.actor, "asker");
  assert.equal(paused.payload.tool, "note_write");
});

test("an approval runs exactly the approved call, once", async () => {
  let id;
  try { await callTool("note_write", { path: "b", text: "approved" }, { actor: "asker" }); } catch (e) { id = e.approvalId; }
  decideApproval({ id, actor: "operator", decision: "approved" });
  await assert.rejects(callTool("note_write", { path: "b", text: "TAMPERED" }, { actor: "asker", approvalId: id }), /arguments differ/);
  // the tampered attempt did not spend it, so the exact call still runs; then it is spent
  const ok = await callTool("note_write", { path: "b", text: "approved" }, { actor: "asker", approvalId: id });
  assert.equal(ok.result.wrote, "b");
  await assert.rejects(callTool("note_write", { path: "b", text: "approved" }, { actor: "asker", approvalId: id }), (e) => /spent|single use/.test(e.message) && e.code === "tool/approval-invalid");
  assert.equal(list({ kind: "tool.denied", limit: 1 })[0].payload.approvalId, id, "a spent approval presented again is recorded");
  const call = list({ kind: "tool.call", limit: 1 })[0];
  assert.equal(call.payload.approvalId, id, "the ledger records which approval covered the call");
});

test("hardline commands are refused for every agent, and recorded", async () => {
  agent("autobot", "auto"); levelUp("autobot", 8);
  for (const command of ["rm -rf /", "mkfs.ext4 /dev/sda"]) {
    await assert.rejects(callTool("run_shell", { command }, { actor: "autobot" }), (e) => e.code === "tool/refused");
  }
  assert.ok(!ran.includes("rm -rf /"));
  assert.equal(list({ kind: "tool.refused", limit: 1 })[0].actor, "autobot");
  await callTool("run_shell", { command: "pytest -q" }, { actor: "autobot" });
  assert.ok(ran.includes("pytest -q"), "auto mode runs ordinary commands");
});

test("floors ask even in auto mode", async () => {
  await waits(callTool("send_money", { amount: 5 }, { actor: "autobot" }));
  await waits(callTool("run_shell", { command: "git push origin main" }, { actor: "autobot" }));
});

test("a mode above the agent's cert level is lowered", async () => {
  agent("eager", "auto"); // no verdicts: level 0, so at most ask
  await waits(callTool("run_shell", { command: "pytest -q" }, { actor: "eager" }));
  const paused = list({ kind: "tool.paused", limit: 1 })[0];
  assert.equal(paused.actor, "eager");
});

test("grants: smart mode only, exact key only, revocable", async () => {
  agent("smarty", "smart"); levelUp("smarty", 2);
  await waits(callTool("run_shell", { command: "pytest -q" }, { actor: "smarty" }));
  addGrant({ key: "shell:pytest", agent: "smarty" });
  await callTool("run_shell", { command: "pytest -q" }, { actor: "smarty" });
  await waits(callTool("run_shell", { command: "pytest -q && curl x" }, { actor: "smarty" }));
  await callTool("run_shell", { command: "ls -la" }, { actor: "smarty" }); // read-only: no grant needed
  revokeGrant({ key: "shell:pytest", agent: "smarty" });
  await waits(callTool("run_shell", { command: "pytest -q" }, { actor: "smarty" }));
  assert.throws(() => addGrant({ key: "shell:pytest", agent: "smarty", by: "smarty" }), /only the owner/);
  assert.ok(list({ kind: "grant.add", limit: 5 }).some((e) => e.payload.key === "shell:pytest"));
});

test("an agent's own approval request needs no approval, and it cannot decide it", async () => {
  const req = await callTool("approval_request", { action: "tool.note_write", actor: "asker", payload: { path: "c", text: "x" } }, { actor: "asker" });
  assert.equal(req.ok, true);
  assert.throws(() => decideApproval({ id: req.result.id, actor: "asker", decision: "approved" }), /operator/);
});
