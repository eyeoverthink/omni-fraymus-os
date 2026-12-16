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
  addGrant({ key: "shell:pytest -q", agent: "smarty" });
  await callTool("run_shell", { command: "pytest -q" }, { actor: "smarty" });
  await waits(callTool("run_shell", { command: "pytest -q && curl x" }, { actor: "smarty" }));
  await callTool("run_shell", { command: "ls -la" }, { actor: "smarty" }); // read-only: no grant needed
  revokeGrant({ key: "shell:pytest -q", agent: "smarty" });
  await waits(callTool("run_shell", { command: "pytest -q" }, { actor: "smarty" }));
  assert.throws(() => addGrant({ key: "shell:pytest -q", agent: "smarty", by: "smarty" }), /only the owner/);
  assert.ok(list({ kind: "grant.add", limit: 5 }).some((e) => e.payload.key === "shell:pytest -q"));
});

test("an agent's own approval request needs no approval, and it cannot decide it", async () => {
  const req = await callTool("approval_request", { action: "tool.note_write", actor: "asker", payload: { path: "c", text: "x" } }, { actor: "asker" });
  assert.equal(req.ok, true);
  assert.throws(() => decideApproval({ id: req.result.id, actor: "asker", decision: "approved" }), /operator/);
});

// ---- review: tests for mutations that survived ------------------------------

test("an approval is bound to its agent: another agent cannot use it", async () => {
  agent("other", "ask");
  let id;
  try { await callTool("note_write", { path: "m2", text: "x" }, { actor: "asker" }); } catch (e) { id = e.approvalId; }
  decideApproval({ id, actor: "operator", decision: "approved" });
  await assert.rejects(callTool("note_write", { path: "m2", text: "x" }, { actor: "other", approvalId: id }), (e) => e.code === "tool/approval-invalid" && /does not match/.test(e.message));
  // still usable by the agent it was made for
  assert.equal((await callTool("note_write", { path: "m2", text: "x" }, { actor: "asker", approvalId: id })).ok, true);
});

test("an expired approval cannot be used, even after the owner approved it", async () => {
  const { requestApproval } = await import("../../core/approvals.mjs");
  const req = requestApproval({ action: "tool.note_write", actor: "asker", payload: { path: "m5", text: "x" }, ttlMs: 1000 });
  decideApproval({ id: req.id, actor: "operator", decision: "approved" });
  run("UPDATE approvals SET expires=? WHERE id=?", Date.now() - 1, req.id);
  await assert.rejects(callTool("note_write", { path: "m5", text: "x" }, { actor: "asker", approvalId: req.id }), /expired/);
});

test("an agent may request approval only for its own tools, briefly, and the card shows the real floor", async () => {
  const { describeApproval } = await import("../../core/gate.mjs");
  const { getApproval } = await import("../../core/approvals.mjs");
  await assert.rejects(callTool("approval_request", { action: "tool.approval_decide", actor: "asker", payload: {} }, { actor: "asker" }), /own tools|approval tools/);
  await assert.rejects(callTool("approval_request", { action: "tool.os_boot", actor: "asker", payload: {} }, { actor: "asker" }), /own tools/);
  const made = await callTool("approval_request", { action: "tool.run_shell", actor: "asker", payload: { command: "git push --force origin main" }, ttlMs: 86_400_000 }, { actor: "asker" });
  const row = getApproval(made.result.id);
  assert.ok(row.expires - row.created <= 3_600_000, "an agent's own request lives at most an hour");
  const card = describeApproval(row);
  assert.equal(card.origin, "agent");
  assert.equal(card.floor, "publish", "the floor is worked out from the call, not taken from the request");
  const refused = await callTool("approval_request", { action: "tool.run_shell", actor: "asker", payload: { command: "rm -rf /" } }, { actor: "asker" });
  assert.match(describeApproval(getApproval(refused.result.id)).refusedByGate, /root filesystem/);
});

test("owner verdicts raise and reset an agent's cert level", async () => {
  const { recordOwnerVerdict } = await import("../../core/verdicts.mjs");
  const { certLadder } = await import("../../core/agencygate.mjs");
  agent("learner", "smart");
  assert.equal(certLadder("learner").level, 0);
  recordOwnerVerdict({ jobId: "j1", agent: "learner", verdict: "VERIFIED", jobStatus: "completed" });
  const two = recordOwnerVerdict({ jobId: "j2", agent: "learner", verdict: "VERIFIED", jobStatus: "completed" });
  assert.equal(two.cert.level, 1);
  assert.throws(() => recordOwnerVerdict({ jobId: "j2", agent: "learner", verdict: "VERIFIED", jobStatus: "completed" }), /already has a verdict/);
  assert.throws(() => recordOwnerVerdict({ jobId: "j3", agent: "learner", verdict: "VERIFIED", jobStatus: "running" }), /completed/);
  assert.throws(() => recordOwnerVerdict({ jobId: "j4", agent: "learner", verdict: "VERIFIED", by: "learner" }), /only the owner/);
  // smart mode is now in effect: a read-only shell command runs without asking
  await callTool("run_shell", { command: "ls -la" }, { actor: "learner" });
  assert.equal(recordOwnerVerdict({ jobId: "j5", agent: "learner", verdict: "INVALID", jobStatus: "completed" }).cert.level, 0);
  await assert.rejects(callTool("run_shell", { command: "ls -la" }, { actor: "learner" }), (e) => e.code === "tool/approval-required");
});

test("agents read only their own memory and their own approvals", async () => {
  const tools = ["memory_write", "memory_search", "approval_list"];
  registerAgent({ id: "alice", role: "t", mode: "auto", defaultTools: tools });
  registerAgent({ id: "bob", role: "t", mode: "auto", defaultTools: tools });
  levelUp("alice", 8); levelUp("bob", 8);
  await callTool("memory_write", { content: "bob's private note 4711" }, { actor: "bob" });
  const fromAlice = (await callTool("memory_search", { query: "4711", agent: "bob" }, { actor: "alice" })).result;
  assert.equal(JSON.stringify(fromAlice).includes("4711"), false, "alice cannot read bob's memory");
  const fromBob = (await callTool("memory_search", { query: "4711" }, { actor: "bob" })).result;
  assert.equal(JSON.stringify(fromBob).includes("4711"), true);
  const approvals = (await callTool("approval_list", {}, { actor: "alice" })).result;
  assert.ok(approvals.every((a) => a.actor === "alice"));
});

test("review 2: the gate takes the workspace from the owner's settings when the agent has none", async () => {
  const { policyContext } = await import("../../core/gate.mjs");
  const { kvSet } = await import("../../core/store.mjs");
  registerAgent({ id: "plain", role: "t", mode: "ask", defaultTools: ["note_read"] });
  const ws = path.join(os.tmpdir(), "omni-settings-ws");
  kvSet("omni.settings", { workspace: ws });
  assert.equal(policyContext("plain").workspace, ws);
  kvSet("omni.settings", {});
});
