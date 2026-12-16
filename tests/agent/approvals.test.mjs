// Approvals, refusals, recovery, cancel, and one job at a time per agent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.OMNI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "omni-agent-approvals-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "omni-agent-approvals-ws-"));

const { defineOSTool } = await import("../../core/kernel.mjs");
const { t } = await import("../../core/schema.mjs");
const { registerAgent } = await import("../../core/agents.mjs");
const { decideApproval, getApproval } = await import("../../core/approvals.mjs");
const { list } = await import("../../core/ledger.mjs");
const { scriptedEngine } = await import("../../engines/scripted.mjs");
const { createRuntime } = await import("../../agent/index.mjs");
const store = await import("../../agent/store.mjs");

const writes = [];
defineOSTool({ name: "note_write", effect: "write", description: "write a note", inputSchema: t.object({ note: t.string({ max: 100 }), text: t.string({ max: 500 }) }), execute: async (a) => { writes.push(a); return { wrote: a.note }; } });
defineOSTool({ name: "note_read", effect: "read", inputSchema: t.object({ note: t.string({ max: 100 }) }), execute: async ({ note }) => ({ note, text: "contents" }) });
defineOSTool({ name: "secret_tool", effect: "read", inputSchema: t.object({}), execute: async () => ({ never: true }) });
const gates = [];
let active = 0;
let maxActive = 0;
defineOSTool({
  name: "hold", effect: "read", inputSchema: t.object({ label: t.string({ max: 50 }) }),
  execute: async ({ label }) => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => gates.push({ label, resolve }));
    active--;
    return { released: label };
  },
});

const agent = (id, mode, tools = ["note_write", "note_read"]) => registerAgent({ id, role: "test agent", mode, workspace: WS, defaultTools: tools });
const engines = {};
const runtime = createRuntime({ engineFor: (id) => engines[id] });
const lastTool = (messages) => messages.filter((m) => m.role === "tool").at(-1);
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); }
}

test("approval: the job waits, the owner approves, the exact call runs once, the job completes", async () => {
  agent("asker", "ask");
  engines.asker = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "n1", text: "approved text" } }] }, "Written."]);
  const approvals = [];
  runtime.events.on("event", (e) => { if (e.type === "approval") approvals.push(e); });
  const { jobId } = runtime.postMessage({ agent: "asker", text: "write n1" });
  await runtime.idle();
  let job = runtime.getJob(jobId);
  assert.equal(job.status, "waiting_approval");
  assert.ok(job.approvalId);
  assert.deepEqual(job.pending.call.args, { note: "n1", text: "approved text" });
  assert.ok(Array.isArray(job.checkpoint) && job.checkpoint.at(-1).role === "assistant", "the checkpoint holds the round so far");
  assert.equal(writes.length, 0, "nothing ran before the owner decided");
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].approvalId, job.approvalId);
  assert.equal(approvals[0].tool, "note_write");

  assert.equal(runtime.onApprovalDecided(job.approvalId).resumed, false, "still pending: nothing happens");
  const approvalId = job.approvalId;
  decideApproval({ id: approvalId, actor: "operator", decision: "approved" });
  assert.equal(runtime.onApprovalDecided(approvalId).resumed, true);
  await runtime.idle();
  job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.result, "Written.");
  assert.deepEqual(writes, [{ note: "n1", text: "approved text" }], "the exact call ran, once");
  assert.equal(getApproval(approvalId).status, "spent");
  const call = list({ kind: "tool.call", limit: 10 }).find((e) => e.payload.tool === "note_write");
  assert.equal(call.payload.approvalId, approvalId);
  assert.equal(call.actor, "asker");
  assert.equal(lastTool(engines.asker.seen[1].messages).content, JSON.stringify({ wrote: "n1" }));
  assert.equal(runtime.onApprovalDecided(approvalId).resumed, false, "a second notice does nothing");
  const states = list({ kind: "agent.job", limit: 50 }).filter((e) => e.payload.jobId === jobId).reverse().map((e) => e.payload.to);
  assert.deepEqual(states, ["queued", "running", "waiting_approval", "queued", "running", "completed"]);
});

test("deny: the model is told the owner did not allow it, and the job completes", async () => {
  agent("denied", "ask");
  const before = writes.length;
  engines.denied = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "n2", text: "no" } }] }, "Understood, I did not write it."]);
  const { jobId } = runtime.postMessage({ agent: "denied", text: "write n2" });
  await runtime.idle();
  const { approvalId } = runtime.getJob(jobId);
  decideApproval({ id: approvalId, actor: "operator", decision: "denied", reason: "not now" });
  runtime.onApprovalDecided(approvalId);
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(writes.length, before, "the denied call never ran");
  assert.match(lastTool(engines.denied.seen[1].messages).content, /owner did not allow this note_write call \(denied\)/);
});

test("a call later in the same round runs after the approved one; the round finishes", async () => {
  agent("pair", "ask");
  engines.pair = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "p1", text: "a" } }, { name: "note_read", args: { note: "p1" } }] }, "both done"]);
  const { jobId } = runtime.postMessage({ agent: "pair", text: "write then read" });
  await runtime.idle();
  const { approvalId } = runtime.getJob(jobId);
  decideApproval({ id: approvalId, actor: "operator", decision: "approved" });
  runtime.onApprovalDecided(approvalId);
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.rounds, 1);
  const tools = engines.pair.seen[1].messages.filter((m) => m.role === "tool");
  assert.deepEqual(tools.map((m) => m.name), ["note_write", "note_read"]);
});

test("a refusal reaches the model as the tool result", async () => {
  agent("planner", "plan");
  const before = writes.length;
  engines.planner = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "n3", text: "x" } }] }, "I can only plan."]);
  const { jobId } = runtime.postMessage({ agent: "planner", text: "write n3" });
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "completed");
  assert.equal(writes.length, before);
  assert.match(lastTool(engines.planner.seen[1].messages).content, /^Refused: .*plan mode allows read-only calls only/);
});

test("a tool outside the agent's defaultTools is denied, and the model is told", async () => {
  agent("narrow", "ask", ["note_read"]);
  engines.narrow = scriptedEngine([{ toolCalls: [{ name: "secret_tool", args: {} }] }, "That tool is not mine."]);
  const { jobId } = runtime.postMessage({ agent: "narrow", text: "use the secret tool" });
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "completed");
  assert.deepEqual(engines.narrow.seen[0].tools, ["note_read"], "only its own tools are offered");
  assert.match(lastTool(engines.narrow.seen[1].messages).content, /Not allowed: agent narrow may not use the tool secret_tool|Not run: secret_tool is not one of the tools available to you/);
});

test("recover(): a job left running goes to review, with a ledger record, and is not replayed", async () => {
  agent("crashy", "ask");
  engines.crashy = scriptedEngine(["should never be asked"]);
  const ids = store.postMessage({ agent: "crashy", text: "this was running when the power went out" });
  assert.ok(store.transition(ids.jobId, "queued", "running"));
  const fresh = createRuntime({ engineFor: (id) => engines[id] });
  const out = fresh.recover();
  await fresh.idle();
  assert.ok(out.review.includes(ids.jobId));
  assert.equal(fresh.getJob(ids.jobId).status, "review");
  assert.equal(engines.crashy.seen.length, 0, "never replayed");
  const rec = list({ kind: "agent.job", limit: 50 }).find((e) => e.payload.jobId === ids.jobId && e.payload.to === "review");
  assert.equal(rec.payload.from, "running");
  assert.match(rec.payload.reason, /not replayed/);
});

test("recover(): queued jobs run", async () => {
  agent("later", "ask");
  engines.later = scriptedEngine(["ran after recovery"]);
  const ids = store.postMessage({ agent: "later", text: "queued before the restart" });
  const fresh = createRuntime({ engineFor: (id) => engines[id] });
  assert.ok(fresh.recover().queued.includes(ids.jobId));
  await fresh.idle();
  assert.equal(fresh.getJob(ids.jobId).result, "ran after recovery");
});

test("recover(): a job waiting on an approval keeps waiting, and continues when decided", async () => {
  agent("patient", "ask");
  engines.patient = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "n4", text: "later" } }] }, "Done after the restart."]);
  const { jobId } = runtime.postMessage({ agent: "patient", text: "write n4" });
  await runtime.idle();
  const { approvalId } = runtime.getJob(jobId);
  const restarted = createRuntime({ engineFor: (id) => engines[id] });
  const out = restarted.recover();
  await restarted.idle();
  assert.ok(out.waiting.includes(jobId));
  assert.equal(restarted.getJob(jobId).status, "waiting_approval");
  assert.equal(restarted.getJob(jobId).approvalId, approvalId);
  decideApproval({ id: approvalId, actor: "operator", decision: "approved" });
  assert.equal(restarted.onApprovalDecided(approvalId).resumed, true);
  await restarted.idle();
  assert.equal(restarted.getJob(jobId).status, "completed");
  assert.ok(writes.some((w) => w.note === "n4"));
});

test("cancel: a running job's engine call is aborted; a queued job never starts", async () => {
  agent("slow", "ask");
  let signalSeen = null;
  // the scripted engine ignores the signal, so this wrapper holds each call open until the signal
  // aborts it, as a real engine's fetch would; then the scripted reply plays (and is discarded)
  const inner = scriptedEngine(["too late", "too late"]);
  engines.slow = {
    ...inner,
    async *turn(req) {
      signalSeen = req.signal;
      await new Promise((resolve) => req.signal.addEventListener("abort", resolve, { once: true }));
      yield* inner.turn(req);
    },
  };
  const first = runtime.postMessage({ agent: "slow", text: "take forever" });
  const second = runtime.postMessage({ agent: "slow", text: "and then this" });
  await until(() => runtime.getJob(first.jobId).status === "running" && signalSeen);
  assert.equal(runtime.getJob(second.jobId).status, "queued");
  assert.equal(runtime.cancelJob(second.jobId).cancelled, true);
  assert.equal(runtime.cancelJob(first.jobId).cancelled, true);
  await runtime.idle();
  assert.equal(signalSeen.aborted, true, "the engine call was aborted");
  assert.equal(runtime.getJob(first.jobId).status, "cancelled");
  assert.equal(runtime.getJob(second.jobId).status, "cancelled");
  assert.equal(runtime.cancelJob(first.jobId).cancelled, false, "a cancelled job stays cancelled");
  assert.ok(list({ kind: "agent.job", limit: 50 }).some((e) => e.payload.jobId === first.jobId && e.payload.from === "running" && e.payload.to === "cancelled" && e.actor === "operator"));
});

test("a waiting job can be cancelled; a late approval does not revive it", async () => {
  agent("dropped", "ask");
  engines.dropped = scriptedEngine([{ toolCalls: [{ name: "note_write", args: { note: "n5", text: "x" } }] }, "never"]);
  const before = writes.length;
  const { jobId } = runtime.postMessage({ agent: "dropped", text: "write n5" });
  await runtime.idle();
  const { approvalId } = runtime.getJob(jobId);
  assert.equal(runtime.cancelJob(jobId).cancelled, true);
  decideApproval({ id: approvalId, actor: "operator", decision: "approved" });
  assert.equal(runtime.onApprovalDecided(approvalId).resumed, false);
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "cancelled");
  assert.equal(writes.length, before);
});

test("one job at a time per agent; different agents run side by side", async () => {
  agent("solo", "ask", ["hold"]);
  agent("other", "ask", ["hold"]);
  // each job's single tool call blocks until the test releases it, so a job stays running
  const work = (label) => [{ toolCalls: [{ name: "hold", args: { label } }] }, `${label} done`];
  engines.solo = scriptedEngine([...work("solo-1"), ...work("solo-2")]);
  engines.other = scriptedEngine(work("other-1"));
  const a1 = runtime.postMessage({ agent: "solo", text: "first" });
  const a2 = runtime.postMessage({ agent: "solo", text: "second" });
  const b1 = runtime.postMessage({ agent: "other", text: "meanwhile" });
  await until(() => gates.length === 2);
  assert.deepEqual(gates.map((g) => g.label).sort(), ["other-1", "solo-1"], "solo's second job has not started; other's runs alongside");
  assert.equal(runtime.getJob(a2.jobId).status, "queued");
  assert.equal(runtime.listJobs({ status: "running" }).filter((j) => j.agent === "solo").length, 1);
  gates.shift().resolve(); gates.shift().resolve();
  await until(() => gates.length === 1);
  assert.equal(gates[0].label, "solo-2");
  gates.shift().resolve();
  await runtime.idle();
  for (const id of [a1.jobId, a2.jobId, b1.jobId]) assert.equal(runtime.getJob(id).status, "completed");
  assert.equal(runtime.getJob(a2.jobId).result, "solo-2 done");
  assert.equal(maxActive, 2);
});
