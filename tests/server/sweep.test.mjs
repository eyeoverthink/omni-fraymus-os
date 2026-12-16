// The periodic sweep that resumes jobs whose approval was decided or expired
// while the runtime missed it, and the owner's knowledge-embedder action.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { freshHome } from "./helpers.mjs";

const home = freshHome("sweep");
process.env.OMNI_HOME = home;

const { sweepWaitingJobs, startApprovalSweep, SWEEP_INTERVAL_MS } = await import("../../server/sweep.mjs");
const { createKnowledgeEmbedderAction } = await import("../../server/knowledge-embedder.mjs");
const { requestApproval, decideApproval, getApproval } = await import("../../core/approvals.mjs");
const { openStore, takeFingerprint } = await import("../../knowledge/index.mjs");

function fakeRuntime(jobs, { failOn = [] } = {}) {
  const calls = [];
  return {
    calls,
    async listJobs({ status } = {}) { return jobs.filter((j) => !status || j.status === status); },
    async onApprovalDecided(id) {
      calls.push(id);
      if (failOn.includes(id)) throw new Error("boom");
      return { resumed: true };
    },
  };
}

test("the sweep resumes jobs whose approval was decided, expired or is gone, and leaves pending ones waiting", async () => {
  const approvals = { a1: { status: "approved" }, a2: { status: "pending" }, a3: { status: "expired" }, a4: { status: "denied" }, a6: { status: "spent" } };
  const jobs = [
    { id: "j1", status: "waiting_approval", approvalId: "a1" },
    { id: "j2", status: "waiting_approval", approvalId: "a2" },
    { id: "j3", status: "waiting_approval", approvalId: "a3" },
    { id: "j4", status: "waiting_approval", approvalId: "a4" },
    { id: "j5", status: "waiting_approval", approvalId: "a5-missing" },
    { id: "j6", status: "waiting_approval", approvalId: null },
    { id: "j7", status: "queued", approvalId: "a1" },
    { id: "j8", status: "waiting_approval", approvalId: "a6" },
  ];
  const runtime = fakeRuntime(jobs, { failOn: ["a3"] });
  const out = await sweepWaitingJobs({ runtime, getApproval: (id) => approvals[id] ?? null });
  assert.deepEqual(runtime.calls, ["a1", "a3", "a4", "a5-missing", "a6"]);
  assert.deepEqual(out.resumed, ["j1", "j4", "j5", "j8"]);
  assert.deepEqual(out.waiting, ["j2"]);
  assert.deepEqual(out.failed.map((f) => f.jobId), ["j3"], "one failure does not stop the others");
});

test("the sweep reads approvals from the core: a decided approval resumes its job", async () => {
  const pending = requestApproval({ action: "tool.memory_write", actor: "concierge", payload: { content: "x" } });
  const decided = requestApproval({ action: "tool.memory_write", actor: "concierge", payload: { content: "y" } });
  decideApproval({ id: decided.id, actor: "operator", decision: "denied" });
  const runtime = fakeRuntime([
    { id: "jp", status: "waiting_approval", approvalId: pending.id },
    { id: "jd", status: "waiting_approval", approvalId: decided.id },
  ]);
  const out = await sweepWaitingJobs({ runtime, getApproval });
  assert.deepEqual(runtime.calls, [decided.id]);
  assert.deepEqual(out.waiting, ["jp"]);
});

test("the sweep runs on an interval (60 s in main) and stops", async () => {
  assert.equal(SWEEP_INTERVAL_MS, 60_000);
  const runtime = fakeRuntime([{ id: "j", status: "waiting_approval", approvalId: "a" }]);
  const stop = startApprovalSweep({ runtime, getApproval: () => ({ status: "approved" }), intervalMs: 15 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  stop();
  const seen = runtime.calls.length;
  assert.ok(seen >= 2, `swept ${seen} times`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runtime.calls.length, seen, "stopped");
  // a runtime without listJobs is not swept, and does not throw
  const none = startApprovalSweep({ runtime: {}, getApproval: () => null, intervalMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  none();
});

// ---- the knowledge embedder: confirm or re-index, by the owner

function fakeEmbedder(seed, dims = 8) {
  const vector = Array.from({ length: dims }, (_, i) => Math.sin((i + 1) * seed));
  return { model: `fake-${seed}`, embed: async (texts) => texts.map(() => vector.slice()) };
}

test("the embedder action confirms a new embedder for the stored vectors, or re-indexes", async () => {
  const dir = path.join(home, "knowledge");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "knowledge.sqlite");
  const first = openStore({ path: file });
  first.bindEmbedder(await takeFingerprint(fakeEmbedder(1)));
  first.close();

  let seed = 2;
  let dims = 8;
  const settings = { knowledge: { embedder: { baseUrl: "http://127.0.0.1:1", model: "x" } } };
  const action = createKnowledgeEmbedderAction({ home, settings: () => settings, createEmbedder: () => fakeEmbedder(seed, dims) });

  const confirmed = await action("confirm");
  assert.equal(confirmed.before.status, "different");
  assert.equal(confirmed.after.by, "confirmed");
  const check = openStore({ path: file });
  assert.equal(check.embedderStatus().stored.model, "fake-2");
  check.close();

  seed = 3;
  dims = 16;
  await assert.rejects(action("confirm"), /re-index/, "another dimension cannot be confirmed");
  const reset = await action("reset");
  assert.equal(reset.after.by, "reset");
  const after = openStore({ path: file });
  assert.equal(after.embedderStatus().stored.dims, 16);
  after.close();

  await assert.rejects(action("delete-everything"), (error) => error.status === 400);
  const unconfigured = createKnowledgeEmbedderAction({ home, settings: () => ({}), createEmbedder: () => fakeEmbedder(1) });
  await assert.rejects(unconfigured("confirm"), (error) => error.status === 503 && /knowledge\.embedder/.test(error.message));
});
