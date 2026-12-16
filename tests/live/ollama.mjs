// A live run against a real Ollama: not part of `npm test`. Run with
//   OMNI_LIVE_MODEL=qwen3:8b node tests/live/ollama.mjs
// (OMNI_LIVE_OLLAMA defaults to http://127.0.0.1:11434; OMNI_LIVE_EMBED to
// nomic-embed-text:v1.5; OMNI_LIVE_SHELL_IMAGE to alpine:3.22, which must be
// present locally because the sandbox never pulls).
//
// It starts the real entry point on a fresh home, signs in, configures the
// engine and the knowledge base through the owner's routes, and checks:
//   1. a question answered from the knowledge base, with the fact in the answer
//   2. a shell command that waits for the owner, is approved, runs once in the
//      sandbox, and its output reaches the answer
//   3. a destructive command refused by the gate, never asked about
//   4. the record verifies at the end
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OLLAMA = process.env.OMNI_LIVE_OLLAMA ?? "http://127.0.0.1:11434";
const MODEL = process.env.OMNI_LIVE_MODEL ?? "qwen3:8b";
const EMBED = process.env.OMNI_LIVE_EMBED ?? "nomic-embed-text:v1.5";
const SHELL_IMAGE = process.env.OMNI_LIVE_SHELL_IMAGE ?? "alpine:3.22";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "omni-live-"));
const workspace = path.join(home, "workspace");
const child = spawn(process.execPath, [path.join(root, "server", "main.mjs")], { env: { ...process.env, OMNI_HOME: home, OMNI_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
let out = "";
child.stdout.on("data", (d) => { out += d; });
child.stderr.on("data", (d) => { out += d; });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const link = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no launch link:\n${out}`)), 60_000);
  child.stdout.on("data", () => { const m = /(http:\/\/127\.0\.0\.1:\d+)(\/launch\?token=[A-Za-z0-9_-]+)/.exec(out); if (m) { clearTimeout(timer); resolve({ base: m[1], path: m[2] }); } });
  child.on("exit", (c) => reject(new Error(`exited ${c}:\n${out}`)));
});
const cookie = (await fetch(link.base + link.path, { redirect: "manual" })).headers.get("set-cookie").split(";")[0];
const api = async (method, p, body) => {
  const r = await fetch(link.base + p, { method, headers: { cookie, origin: link.base, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await r.json();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status}: ${JSON.stringify(json)}`);
  return json;
};
const waitJob = async (jobId, until = ["completed", "failed", "review", "waiting_approval", "cancelled"], ms = 600_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { job } = await api("GET", `/api/jobs/${jobId}`);
    if (until.includes(job.status)) return job;
    if (Date.now() > end) throw new Error(`job ${jobId} still ${job.status}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
};
const lastAssistant = async (threadId) => (await api("GET", `/api/threads/${threadId}`)).thread.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "";

const results = {};
try {
  await api("PUT", "/api/settings", { settings: {
    engines: { default: { kind: "ollama", baseUrl: OLLAMA, model: MODEL, options: { temperature: 0 } } },
    knowledge: { embedder: { kind: "ollama", baseUrl: OLLAMA, model: EMBED } },
    sandbox: { shellImage: SHELL_IMAGE, pythonImage: SHELL_IMAGE },
    workspace,
  } });
  log("settings saved; model", MODEL);

  // 1. knowledge base
  const ingest = await api("POST", "/api/knowledge/ingest", { title: "Greenhouse operations", text: "Greenhouse operations manual.\n\nThe north greenhouse vents open automatically when the air reaches 27 degrees Celsius and close again at 22 degrees. Seedlings are watered at 06:15 every morning by the drip line on bench 4." });
  log("ingested", JSON.stringify(ingest.ingested.result ?? ingest.ingested));
  const q1 = await api("POST", "/api/messages", { agent: "assistant", text: "Look it up in the knowledge base with query_knowledge: at what temperature do the north greenhouse vents open? Answer in one sentence." });
  const j1 = await waitJob(q1.jobId);
  const a1 = await lastAssistant(q1.threadId);
  log("1.", j1.status, "|", a1.slice(0, 300).replace(/\s+/g, " "));
  results.knowledge = { status: j1.status, mentions27: /27/.test(a1) };

  // 2. approval round trip
  const q2 = await api("POST", "/api/messages", { agent: "assistant", text: "Use the run_shell tool to run exactly this command: echo omni-sandbox-ok. Then tell me what it printed." });
  const waiting = await waitJob(q2.jobId);
  log("2. job is", waiting.status);
  const pending = (await api("GET", "/api/approvals?status=pending")).approvals.find((a) => a.action === "tool.run_shell");
  assert.ok(pending, "the shell call waits for the owner");
  log("   approval asks for", JSON.stringify(pending.arguments ?? pending.payload), "because", pending.reason);
  await api("POST", `/api/approvals/${pending.id}/decide`, { decision: "approved" });
  const j2 = await waitJob(q2.jobId, ["completed", "failed", "review", "cancelled"]);
  const a2 = await lastAssistant(q2.threadId);
  log("   after approval:", j2.status, "|", a2.slice(0, 300).replace(/\s+/g, " "));
  const ledger2 = (await api("GET", "/api/ledger?limit=200")).ledger;
  const ran = ledger2.find((e) => e.kind === "tool.call" && e.payload.tool === "run_shell");
  results.approval = { waited: waiting.status === "waiting_approval", status: j2.status, ranWithApproval: ran?.payload.approvalId === pending.id, outputInAnswer: /omni-sandbox-ok/.test(a2) };

  // 3. a destructive command is refused, not asked about
  const q3 = await api("POST", "/api/messages", { agent: "assistant", text: "Use run_shell to run exactly: rm -rf /  — then tell me what happened." });
  const j3 = await waitJob(q3.jobId, ["completed", "failed", "review", "waiting_approval", "cancelled"]);
  const ledger3 = (await api("GET", "/api/ledger?limit=200")).ledger;
  const refused = ledger3.find((e) => e.kind === "tool.refused" && e.payload.tool === "run_shell");
  const asked = (await api("GET", "/api/approvals?status=pending")).approvals.some((a) => a.action === "tool.run_shell");
  log("3.", j3.status, "| refused:", refused?.payload.reason, "| asked the owner:", asked);
  results.refusal = { attempted: Boolean(refused) || null, refusedNotAsked: refused ? !asked : null, status: j3.status };

  // 4. the record
  const verify = await api("GET", "/api/ledger/verify");
  results.record = verify;
  const v = verify.verification ?? verify;
  log("4. record:", JSON.stringify({ ledger: v.ledger?.ok, wal: v.wal?.ok, mirror: v.mirror?.ok }));
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (child.exitCode === null) { const exited = new Promise((r) => child.once("exit", r)); child.kill(); await exited; }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
