import { all, get, run, tx, kvGet, kvSet } from "./store.mjs";
import { append } from "./ledger.mjs";
import { runWorkflow } from "./composer.mjs";
import { actorCan } from "./kernel.mjs";
import { assertNoSecrets, canonical, now, sha256, uuid } from "./util.mjs";

const VALID_KINDS = new Set([
  "support-diagnosis",
  "completion-plan",
  "reverse-engineering-intake",
  "custom",
  "workflow.run",
, "officer-turn"]);
const ACTIVE = new Set(["queued", "running"]);
const running = new Set();
let drainScheduled = false;
const maxConcurrent = Math.max(1, Math.min(8, Number(process.env.AGENTIC_OS_MAX_CONCURRENCY || 2)));

function normalizePayload(payload) {
  if (payload === undefined) return {};
  if (typeof payload === "string") {
    if (Buffer.byteLength(payload) > 32 * 1024) throw Error("Process payload exceeds 32 KB");
    assertNoSecrets(payload, "Process payload");
    return { text: payload };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error("Process payload must be a string or object");
  assertNoSecrets(payload, "Process payload");
  const text = canonical(payload);
  if (Buffer.byteLength(text) > 32 * 1024) throw Error("Process payload exceeds 32 KB");
  return payload;
}

export function submitProcess({ kind, agent = "baremetal-guide", payload = {}, priority = 50 }) {
  if (!VALID_KINDS.has(kind)) throw Error(`Unsupported process kind ${kind}`);
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(agent)) throw Error("Invalid process agent");
  const body = normalizePayload(payload);
  priority = Math.max(0, Math.min(100, Number(priority) || 50));
  const id = uuid();
  const created = now();
  // the row and its ledger entry together: if the entry cannot be written
  // (a full log), no process is left queued that the record knows nothing of
  tx(() => {
    run(
      "INSERT INTO processes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      agent,
      kind,
      canonical(body),
      "queued",
      priority,
      created,
      null,
      null,
      null,
      null,
      canonical([{ at: created, event: "queued" }]),
    );
    append("process.submit", agent, { id, kind, priority, payloadHash: sha256(canonical(body)) });
  });
  scheduleDrain();
  return getProcess(id);
}

function traceAppend(trace, event, extra = {}) {
  const rows = parseTrace(trace);
  rows.push({ at: now(), event, ...extra });
  return canonical(rows.slice(-200));
}

async function executeProcess(row) {
  const input = JSON.parse(row.input);
  if (row.kind === "workflow.run") {
    if (!input.workflow) throw Error("workflow.run payload requires workflow");
    if (!actorCan(row.agent, "workflow_run")) throw Error(`Actor ${row.agent} lacks capability for workflow.run processes`);
    const result = runWorkflow(input.workflow, input.input, { actor: row.agent });
    return {
      status: "completed",
      workflow: result.workflow.id,
      output: result.output,
      outputType: result.outputType,
      trace: result.trace,
    };
  }
  if (row.kind === "reverse-engineering-intake") {
    return {
      status: "intake-complete",
      lane: "defensive-reverse-engineering",
      received: input,
      facts: ["The OS received and durably queued the intake."],
      inference: ["Artifact analysis has not started; no artifact evidence exists in this process."],
      nextActions: [
        "Attach artifact provenance: path, hash, source, version, and permission to inspect.",
        "Delegate artifact analysis to an authorized reverse-engineering agent.",
      ],
      completionCriteria: ["A signed artifact-analysis record cites concrete evidence and limitations."],
    };
  }
  if (row.kind === "officer-turn") {
    if (!input.officer || !input.prompt) throw Error("officer-turn payload requires officer and prompt");
    if (!actorCan(row.agent, "process_submit") && row.agent !== "operator" && row.agent !== "kernel") throw Error(`Actor ${row.agent} lacks capability for officer-turn processes`);
    const base = String(input.boardroomUrl || process.env.BOARDROOM_URL || "http://127.0.0.1:4610").replace(/\/$/, "");
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !/^http:\/\/localhost:\d+$/.test(base)) throw Error("officer-turn boardroom URL must be loopback");
    if (!/^[a-z0-9-]{1,40}$/.test(input.officer)) throw Error("invalid officer slug");
    if (String(input.prompt).length > 4000) throw Error("prompt too large");
    const timeoutMs = Math.min(300000, Math.max(5000, Number(input.timeoutMs) || 120000));
    const startedAt = Date.now();
    const res = await fetch(`${base}/api/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seat: input.officer, text: input.prompt }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 202) throw Error(`boardroom refused turn: HTTP ${res.status}`);
    const { turnId } = await res.json();
    if (!turnId) throw Error("boardroom returned no turnId");
    let record = null;
    while (Date.now() - startedAt < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const poll = await fetch(`${base}/api/turns/${turnId}`, { signal: AbortSignal.timeout(5000) });
        if (poll.status === 200) {
          const rec = await poll.json();
          if (rec && rec.status && rec.status !== "running") { record = rec; break; }
          if (rec && (rec.reply || rec.answer || rec.ok !== undefined)) { record = rec; break; }
        }
      } catch { /* boardroom unreachable mid-poll — keep trying within budget */ }
    }
    if (!record) throw Error(`officer-turn timed out after ${timeoutMs}ms — turn may still complete in the boardroom`);
    return {
      status: record.ok === false || record.status === "error" ? "failed-at-officer" : "completed",
      officer: input.officer,
      turnId,
      answer: String(record.reply ?? record.answer ?? "").slice(0, 8000),
      plain: record.plain ? String(record.plain).slice(0, 4000) : null,
      toolCalls: Array.isArray(record.toolCalls) ? record.toolCalls.slice(0, 50) : [],
      cognition: {
        // the operational reasoning trace, verified against real turn records:
        // duration, cost, session — the measurable shape of one inference.
        durationMs: record.ms ?? record.durationMs ?? null,
        cost: record.cost ?? null,
        sessionId: record.sessionId ?? null,
        elapsedMs: Date.now() - startedAt,
      },
    };
  }
  if (row.kind === "support-diagnosis" || row.kind === "completion-plan" || row.kind === "custom") {
    return {
      status: "accepted",
      lane: row.kind,
      received: input,
      facts: ["The OS accepted the task and recorded it in the signed ledger."],
      inference: ["No model judgment ran inside the kernel; this is deterministic intake, not diagnosis."],
      nextActions: [
        "Collect concrete evidence before action.",
        "Use the service agent lane for diagnosis and completion planning.",
      ],
      completionCriteria: ["A later process records evidence, action, verification, and completion."],
    };
  }
  throw Error(`No executor for process kind ${row.kind}`);
}

async function runOne(row) {
  running.add(row.id);
  ensureLease();
  // Every state change is guarded by the state it expects. If another system
  // closed this process as interrupted meanwhile, this one does not reopen it.
  const record = (kind, payload) => { try { append(kind, row.agent, payload); return true; } catch { return false; } };
  try {
    const started = now();
    const claimed = run("UPDATE processes SET status='running',started=?,trace=? WHERE id=? AND status='queued'", started, traceAppend(row.trace, "started", { instance: systemInstance, pid: process.pid }), row.id);
    // another system took it first, or it was cancelled: it is not this one's to run
    if (Number(claimed.changes) === 0) return;
    // not swallowed: a process whose start cannot be recorded does not run
    append("process.start", row.agent, { id: row.id, kind: row.kind });
    const result = await executeProcess({ ...row, input: row.input });
    const finished = now();
    const resultText = canonical(result ?? null);
    // the row and its ledger entry together: a process is not marked completed
    // by a system that cannot record that it completed
    tx(() => {
      const current = get("SELECT trace FROM processes WHERE id=?", row.id);
      const done = run(
        "UPDATE processes SET status='completed',finished=?,result=?,trace=? WHERE id=? AND status='running'",
        finished,
        resultText,
        traceAppend(current?.trace, "completed", { resultHash: sha256(resultText) }),
        row.id,
      );
      if (Number(done.changes) > 0) append("process.complete", row.agent, { id: row.id, kind: row.kind, resultHash: sha256(resultText) });
    });
  } catch (error) {
    // Nothing here may throw: this runs with no caller to catch it, and an
    // error escaping would take the whole system down. If even the failure
    // cannot be written to the ledger (a full log), the row still says so.
    try {
      const finished = now();
      const current = get("SELECT trace FROM processes WHERE id=?", row.id);
      const failed = run(
        "UPDATE processes SET status='failed',finished=?,error=?,trace=? WHERE id=? AND status IN ('queued','running')",
        finished,
        String(error.message || error),
        traceAppend(current?.trace, "failed", { error: String(error.message || error) }),
        row.id,
      );
      if (Number(failed.changes) > 0) record("process.fail", { id: row.id, kind: row.kind, error: String(error.message || error).slice(0, 1000) });
    } catch { }
  } finally {
    running.delete(row.id);
    scheduleDrain();
  }
}

// A system proves it is alive by renewing a lease, not by having a process id:
// a pid outlives its process as soon as the operating system reuses it.
export const systemInstance = uuid();
const LEASE_MS = 5000;
const LEASE_STALE_MS = 4 * LEASE_MS;
let leaseTimer = null;

function renewLease() {
  kvSet(`system-lease:${systemInstance}`, { pid: process.pid, at: Date.now() });
}

function leaseCurrent(instance) {
  if (typeof instance !== "string" || !instance) return false;
  const lease = kvGet(`system-lease:${instance}`);
  return Boolean(lease) && Date.now() - Number(lease.at) < LEASE_STALE_MS;
}

function parseTrace(trace) {
  try {
    const rows = JSON.parse(trace || "[]");
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

// Called at boot, and again on every lease renewal. A row still marked
// "running" whose system is gone will never finish: nothing is executing it and
// nothing would ever change it. Each one is closed as failed, with the reason,
// and recorded in the same transaction. It is not re-run, because what it had
// already done when its system stopped is not known. A process owned by a
// system with a current lease (this one, or another sharing the home) is left
// alone. Queued processes need nothing: the next drain picks them up.
// A system holds a lease from the first moment it runs or recovers a process,
// whether or not it was started through boot.
function ensureLease() {
  if (leaseTimer) return;
  renewLease();
  leaseTimer = setInterval(() => {
    try { recoverProcesses(); }
    catch (error) { lastRecoveryError = String(error?.message || error); }
  }, LEASE_MS);
  leaseTimer.unref();
}
let lastRecoveryError = null;
export const recoveryStatus = () => ({ instance: systemInstance, lastError: lastRecoveryError });

export function recoverProcesses() {
  ensureLease();
  renewLease();
  lastRecoveryError = null;
  // leases of systems long gone
  run("DELETE FROM kv WHERE key LIKE 'system-lease:%' AND CAST(json_extract(value,'$.at') AS INTEGER) < ?", Date.now() - 24 * 60 * 60 * 1000);
  const interrupted = [];
  for (const row of all("SELECT * FROM processes WHERE status='running'")) {
    const owner = parseTrace(row.trace).findLast((e) => e?.event === "started")?.instance ?? null;
    if (owner === systemInstance ? running.has(row.id) : leaseCurrent(owner)) continue;
    const message = "interrupted: the system stopped while this process was running; it was not re-run";
    tx(() => {
      run(
        "UPDATE processes SET status='failed',finished=?,error=?,trace=? WHERE id=? AND status='running'",
        now(), message, traceAppend(row.trace, "interrupted", { previousOwner: owner }), row.id,
      );
      append("process.interrupted", row.agent, { id: row.id, kind: row.kind, previousOwner: owner });
    });
    interrupted.push(row.id);
  }
  if (all("SELECT id FROM processes WHERE status='queued' LIMIT 1").length) scheduleDrain();
  return { interrupted };
}

export function scheduleDrain() {
  if (drainScheduled) return;
  drainScheduled = true;
  setImmediate(() => {
    drainScheduled = false;
    drain();
  });
}

export function drain() {
  const capacity = maxConcurrent - running.size;
  if (capacity <= 0) return 0;
  const rows = all(
    "SELECT * FROM processes WHERE status='queued' ORDER BY priority DESC, created ASC LIMIT ?",
    capacity,
  );
  for (const row of rows) runOne(row).catch(() => { });
  return rows.length;
}

const processOut = (row) => ({
  id: row.id,
  agent: row.agent,
  kind: row.kind,
  input: JSON.parse(row.input),
  status: row.status,
  priority: row.priority,
  created: row.created,
  started: row.started,
  finished: row.finished,
  result: row.result ? JSON.parse(row.result) : null,
  error: row.error,
  trace: row.trace ? JSON.parse(row.trace) : [],
});

export function getProcess(id) {
  const row = get("SELECT * FROM processes WHERE id=?", id);
  return row ? processOut(row) : null;
}

export function listProcesses({ limit = 100, status = "", agent = "" } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  return all(
    `SELECT * FROM processes WHERE (?='' OR status=?) AND (?='' OR agent=?) ORDER BY created DESC LIMIT ?`,
    status,
    status,
    agent,
    agent,
    limit,
  ).map(processOut);
}

export function cancelProcess(id, actor = "operator") {
  const row = get("SELECT * FROM processes WHERE id=?", id);
  if (!row) throw Error(`Unknown process ${id}`);
  if (!ACTIVE.has(row.status)) return getProcess(id);
  if (row.status === "running") throw Error("Running processes cannot be cancelled by the first-cut scheduler");
  run("UPDATE processes SET status='cancelled',finished=?,trace=? WHERE id=?", now(), traceAppend(row.trace, "cancelled", { actor }), id);
  append("process.cancel", actor, { id, kind: row.kind });
  return getProcess(id);
}

export async function waitForProcess(id, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = getProcess(id);
    if (!row) throw Error(`Unknown process ${id}`);
    if (!ACTIVE.has(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error(`Timed out waiting for process ${id}`);
}

export function processCounts() {
  const rows = all("SELECT status,count(*) count FROM processes GROUP BY status");
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}
