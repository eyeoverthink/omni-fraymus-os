// The turn loop: replies, tool rounds, caps, truncation, repeated calls, the context budget,
// engine errors, and the ledger record of every message and job transition.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.OMNI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "omni-agent-loop-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "omni-agent-loop-ws-"));

const { defineOSTool } = await import("../../core/kernel.mjs");
const { t } = await import("../../core/schema.mjs");
const { registerAgent } = await import("../../core/agents.mjs");
const { list } = await import("../../core/ledger.mjs");
const { scriptedEngine } = await import("../../engines/scripted.mjs");
const { createRuntime } = await import("../../agent/index.mjs");
const { TRIMMED_MARKER } = await import("../../agent/loop.mjs");

const lookups = [];
defineOSTool({ name: "lookup", effect: "read", description: "look something up", inputSchema: t.object({ q: t.string({ max: 200 }) }), execute: async ({ q }) => { lookups.push(q); return { answer: `about ${q}` }; } });
defineOSTool({ name: "big_read", effect: "read", inputSchema: t.object({ n: t.integer({ min: 1, max: 100000 }) }), execute: async ({ n }) => "x".repeat(n) });

const agent = (id, tools = ["lookup", "big_read"]) => registerAgent({ id, role: "test agent", mode: "ask", workspace: WS, defaultTools: tools });
const engines = {};
const runtime = createRuntime({ engineFor: (id) => engines[id] });
const lastTool = (messages) => messages.filter((m) => m.role === "tool").at(-1);

test("a reply with no tools: one engine call, the answer is stored, the job completes", async () => {
  agent("quiet", []);
  engines.quiet = scriptedEngine(["Hello, owner."]);
  const { threadId, jobId } = runtime.postMessage({ agent: "quiet", text: "hi" });
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.result, "Hello, owner.");
  assert.equal(engines.quiet.seen.length, 1);
  assert.deepEqual(engines.quiet.seen[0].tools, []);
  const thread = runtime.getThread(threadId);
  assert.deepEqual(thread.messages.map((m) => [m.role, m.text]), [["user", "hi"], ["assistant", "Hello, owner."]]);
  assert.equal(thread.agent, "quiet");
  assert.ok(runtime.listThreads().some((x) => x.id === threadId));
});

test("a tool round then an answer: the call goes through the gate and its result reaches the model", async () => {
  agent("looker");
  engines.looker = scriptedEngine([{ text: "let me check", toolCalls: [{ name: "lookup", args: { q: "tides" } }] }, "Tides are caused by the moon."]);
  const { jobId } = runtime.postMessage({ agent: "looker", text: "why tides?" });
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.result, "Tides are caused by the moon.");
  assert.deepEqual(lookups, ["tides"]);
  assert.deepEqual([...engines.looker.seen[0].tools].sort(), ["big_read", "lookup"], "only the agent's defaultTools are offered");
  const second = engines.looker.seen[1].messages;
  assert.equal(second.at(-2).role, "assistant");
  assert.equal(second.at(-2).toolCalls[0].name, "lookup");
  assert.equal(lastTool(second).content, JSON.stringify({ answer: "about tides" }));
  const call = list({ kind: "tool.call", limit: 5 }).find((e) => e.payload.tool === "lookup");
  assert.equal(call.actor, "looker", "the call was made as the agent, through callTool");
  assert.equal(job.rounds, 1);
  assert.equal(job.calls, 1);
});

test("the round cap: 6 tool rounds for a reply, then one final call with no tools", async () => {
  agent("roundy");
  let n = 0;
  const step = (messages, tools) => (tools.length ? { toolCalls: [{ name: "lookup", args: { q: `r${++n}` } }] } : "final after the cap");
  engines.roundy = scriptedEngine(Array.from({ length: 20 }, () => step));
  const { jobId } = runtime.postMessage({ agent: "roundy", text: "keep going" });
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.result, "final after the cap");
  assert.equal(engines.roundy.seen.length, 7);
  for (const s of engines.roundy.seen.slice(0, 6)) assert.ok(s.tools.length > 0);
  assert.deepEqual(engines.roundy.seen[6].tools, [], "the last call offers no tools");
  assert.equal(job.rounds, 6);
});

test("a task job gets 12 rounds", async () => {
  agent("tasker");
  let n = 0;
  const step = (messages, tools) => (tools.length ? { toolCalls: [{ name: "lookup", args: { q: `t${++n}` } }] } : "task done");
  engines.tasker = scriptedEngine(Array.from({ length: 30 }, () => step));
  const { jobId } = runtime.postMessage({ agent: "tasker", text: "a long task", kind: "task" });
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "completed");
  assert.equal(engines.tasker.seen.length, 13);
  assert.deepEqual(engines.tasker.seen[12].tools, []);
  assert.match(engines.tasker.seen[0].messages[0].content, /^Background job/);
});

test("the 24-call cap: calls past it are not run, the model is told, then the final no-tools call", async () => {
  agent("busy");
  const before = lookups.length;
  let n = 0;
  const five = (messages, tools) => (tools.length ? { toolCalls: Array.from({ length: 5 }, () => ({ name: "lookup", args: { q: `c${++n}` } })) } : "stopped at the budget");
  engines.busy = scriptedEngine(Array.from({ length: 20 }, () => five));
  const { jobId } = runtime.postMessage({ agent: "busy", text: "many calls", kind: "task" });
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "completed");
  assert.equal(lookups.length - before, 24, "exactly 24 calls ran");
  assert.equal(job.calls, 24);
  assert.equal(engines.busy.seen.length, 6, "5 rounds with tools, then the final call");
  assert.deepEqual(engines.busy.seen[5].tools, []);
  assert.match(lastTool(engines.busy.seen[5].messages).content, /budget of 24 tool calls/);
});

test("tool results are cut to 4,000 characters", async () => {
  agent("reader");
  engines.reader = scriptedEngine([{ toolCalls: [{ name: "big_read", args: { n: 10000 } }] }, "read it"]);
  const { jobId } = runtime.postMessage({ agent: "reader", text: "read a lot" });
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "completed");
  const content = lastTool(engines.reader.seen[1].messages).content;
  assert.ok(content.startsWith("x".repeat(4000)));
  assert.ok(!content.startsWith("x".repeat(4001)));
  assert.match(content, /truncated 6000 characters/);
});

test("an identical repeated call is not run twice; the model is told", async () => {
  agent("repeater");
  const before = lookups.length;
  engines.repeater = scriptedEngine([
    { toolCalls: [{ name: "lookup", args: { q: "same" } }] },
    { toolCalls: [{ name: "lookup", args: { q: "same" } }] },
    "ok",
  ]);
  const { jobId } = runtime.postMessage({ agent: "repeater", text: "again" });
  await runtime.idle();
  assert.equal(runtime.getJob(jobId).status, "completed");
  assert.equal(lookups.length - before, 1);
  assert.match(lastTool(engines.repeater.seen[2].messages).content, /already made earlier in this job/);
  assert.equal(runtime.getJob(jobId).calls, 1);
});

test("old tool results become stubs when the context grows past the budget", async () => {
  const small = createRuntime({ engineFor: (id) => engines[id], limits: { contextTokens: 2500 } });
  agent("budget");
  engines.budget = scriptedEngine([
    { toolCalls: [{ name: "big_read", args: { n: 3900 } }] },
    { toolCalls: [{ name: "big_read", args: { n: 3901 } }] },
    { toolCalls: [{ name: "big_read", args: { n: 3902 } }] },
    "done",
  ]);
  const notes = [];
  small.events.on("event", (e) => { if (e.type === "tool" && e.phase === "note") notes.push(e); });
  const { jobId } = small.postMessage({ agent: "budget", text: "fill the window" });
  await small.idle();
  assert.equal(small.getJob(jobId).status, "completed");
  const tools = engines.budget.seen[3].messages.filter((m) => m.role === "tool");
  assert.ok(tools[0].content.startsWith(TRIMMED_MARKER), "the oldest result is a stub");
  assert.match(tools[0].content, /3900 characters from big_read/);
  assert.ok(notes.length > 0, "a note event says results were shortened");
});

test("an engine done with stop error fails the job with the error recorded", async () => {
  agent("broken");
  // the scripted engine cannot report an error itself: this wrapper turns its reply into the
  // { type: "done", stop: "error" } event a real engine sends when its server fails
  const inner = scriptedEngine(["(lost in transit)"]);
  engines.broken = {
    ...inner,
    async *turn(req) {
      for await (const ev of inner.turn(req)) {
        if (ev.type === "done") yield { type: "done", stop: "error", error: new Error("model server down") };
        else if (ev.type !== "text") yield ev;
      }
    },
  };
  const { jobId } = runtime.postMessage({ agent: "broken", text: "hello?" });
  await runtime.idle();
  const job = runtime.getJob(jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error, /model server down/);
  const rec = list({ kind: "agent.job", limit: 50 }).find((e) => e.payload.jobId === jobId && e.payload.to === "failed");
  assert.match(rec.payload.error, /model server down/);
});

test("every message and every job transition is on the ledger", async () => {
  agent("audited");
  engines.audited = scriptedEngine([{ toolCalls: [{ name: "lookup", args: { q: "ledger" } }] }, "recorded"]);
  const events = [];
  runtime.events.on("event", (e) => events.push(e));
  const { threadId, jobId } = runtime.postMessage({ agent: "audited", text: "audit me" });
  await runtime.idle();
  const thread = runtime.getThread(threadId);
  const messages = list({ kind: "agent.message", limit: 500 }).filter((e) => e.payload.threadId === threadId);
  assert.equal(messages.length, thread.messages.length);
  for (const m of thread.messages) {
    const rec = messages.find((e) => e.payload.id === m.id);
    assert.ok(rec, `message ${m.seq} on the ledger`);
    assert.equal(rec.payload.chars, m.text.length);
  }
  const transitions = list({ kind: "agent.job", limit: 500 }).filter((e) => e.payload.jobId === jobId).reverse().map((e) => [e.payload.from, e.payload.to]);
  assert.deepEqual(transitions, [[null, "queued"], ["queued", "running"], ["running", "completed"]]);
  assert.ok(list({ kind: "agent.job.checkpoint", limit: 50 }).some((e) => e.payload.jobId === jobId && e.payload.rounds === 1));
  assert.ok(events.some((e) => e.type === "message" && e.jobId === jobId));
  assert.ok(events.some((e) => e.type === "text" && e.jobId === jobId));
  assert.ok(events.some((e) => e.type === "tool" && e.phase === "call" && e.name === "lookup"));
  assert.deepEqual(events.filter((e) => e.type === "job" && e.jobId === jobId).map((e) => e.status), ["queued", "running", "completed"]);
});

test("review 2: a tool call written in the final no-tools round is not run", async () => {
  agent("stubborn");
  const before = lookups.length;
  // always asks for a tool, even when none is offered
  engines.stubborn = scriptedEngine(Array.from({ length: 20 }, () => () => ({ toolCalls: [{ name: "lookup", args: { q: `x${Math.random()}` } }] })));
  const { jobId } = runtime.postMessage({ agent: "stubborn", text: "keep going" });
  await runtime.idle();
  assert.equal(lookups.length - before, 6, "six rounds ran tools; the final round's call did not run");
  assert.equal(runtime.getJob(jobId).rounds, 6);
});

test("review 2: the kernel and the owner never take messages as agents", () => {
  for (const id of ["kernel", "operator"]) assert.throws(() => runtime.postMessage({ agent: id, text: "run something" }), /does not take messages/);
});
