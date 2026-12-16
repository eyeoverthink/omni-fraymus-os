// Threads, messages and jobs, in the core database.
//
// Every message and every job state change is written in one transaction together with a ledger
// record, so the table and the ledger never disagree about what happened. The ledger record holds
// the message's SHA-256 and length, not its text (the table holds the text; the hash binds it).
//
// The messages table is named `thread_messages`: core/bus.mjs already owns a table called
// `messages` (signed agent-to-agent mail) in the same database, with a different shape.
//
// Job states:
//   queued            waiting for its agent's turn
//   running           the turn loop is working on it
//   waiting_approval  a tool call waits for the owner; holds the approval id, the pending call
//                     and the checkpoint
//   review            it was running when the system stopped; it is never replayed on its own
//   completed, failed, cancelled   final

import { db, get, all, tx } from "../core/store.mjs";
import { append } from "../core/ledger.mjs";
import { now, sha256, uuid } from "../core/util.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS threads(
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_messages(
  id TEXT PRIMARY KEY, threadId TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, actor TEXT NOT NULL,
  text TEXT NOT NULL, jobId TEXT, created INTEGER NOT NULL, UNIQUE(threadId, seq)
);
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, threadId TEXT NOT NULL, messageId TEXT NOT NULL, agent TEXT NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL, rounds INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
  checkpoint TEXT, seen TEXT, pending TEXT, approvalId TEXT, result TEXT, error TEXT,
  created INTEGER NOT NULL, updated INTEGER NOT NULL, started INTEGER, finished INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_agent_status ON jobs(agent, status, created);
CREATE INDEX IF NOT EXISTS thread_messages_thread ON thread_messages(threadId, seq);`);

export const JOB_STATES = ["queued", "running", "waiting_approval", "review", "completed", "failed", "cancelled"];
export const FINAL_STATES = ["completed", "failed", "cancelled"];
export const JOB_KINDS = ["reply", "task"];
const MAX_MESSAGE_CHARS = 256 * 1024;

// Which changes are allowed. Anything else is refused, so a cancelled or finished job can never
// be moved back into the loop by a late write.
const TRANSITIONS = {
  queued: ["running", "cancelled"],
  running: ["waiting_approval", "completed", "failed", "cancelled", "review"],
  waiting_approval: ["queued", "cancelled"],
  review: ["cancelled"],
  completed: [], failed: [], cancelled: [],
};

const ledgerActor = (actor) => (/^[A-Za-z0-9_.:-]{1,80}$/.test(actor || "") ? actor : "kernel");

function parseJob(row, { withCheckpoint = true } = {}) {
  if (!row) return null;
  const job = {
    id: row.id, threadId: row.threadId, messageId: row.messageId, agent: row.agent, kind: row.kind, status: row.status,
    rounds: row.rounds, calls: row.calls, approvalId: row.approvalId ?? null,
    pending: row.pending ? JSON.parse(row.pending) : null,
    result: row.result ?? null, error: row.error ?? null,
    created: row.created, updated: row.updated, started: row.started ?? null, finished: row.finished ?? null,
  };
  if (withCheckpoint) {
    job.checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : null;
    job.seen = row.seen ? JSON.parse(row.seen) : [];
  }
  return job;
}

function insertMessage({ threadId, role, actor, text, jobId = null }) {
  const body = String(text ?? "");
  if (body.length > MAX_MESSAGE_CHARS) throw Error(`message longer than ${MAX_MESSAGE_CHARS} characters`);
  const seq = (get("SELECT max(seq) n FROM thread_messages WHERE threadId=?", threadId)?.n ?? 0) + 1;
  const row = { id: uuid(), threadId, seq, role, actor, text: body, jobId, created: now() };
  db.prepare("INSERT INTO thread_messages VALUES(?,?,?,?,?,?,?,?)").run(row.id, threadId, seq, role, actor, body, jobId, row.created);
  db.prepare("UPDATE threads SET updated=? WHERE id=?").run(row.created, threadId);
  append("agent.message", ledgerActor(actor), { id: row.id, threadId, seq, role, jobId, sha256: sha256(body), chars: body.length });
  return row;
}

/**
 * Store an owner (or caller) message and queue a job for it, creating the thread when needed.
 * One transaction: thread, message, job and their ledger records.
 */
export function postMessage({ threadId, agent, text, actor = "operator", kind = "reply" }) {
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(agent || "")) throw Error("invalid agent id");
  // the kernel and the owner are not agents: their tool calls pass the gate unasked
  if (agent === "kernel" || agent === "operator") throw Error(`${agent} does not take messages; only agents do`);
  if (typeof text !== "string" || !text.trim()) throw Error("message text required");
  if (!JOB_KINDS.includes(kind)) throw Error(`job kind must be one of ${JOB_KINDS.join(", ")}`);
  return tx(() => {
    let thread = threadId ? get("SELECT * FROM threads WHERE id=?", threadId) : null;
    if (threadId && !thread) throw Error(`no thread ${threadId}`);
    if (thread && thread.agent !== agent) throw Error(`thread ${threadId} belongs to agent ${thread.agent}`);
    if (!thread) {
      const t = now();
      thread = { id: uuid(), agent, title: text.trim().replace(/\s+/g, " ").slice(0, 80), created: t, updated: t };
      db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(thread.id, agent, thread.title, t, t);
      append("agent.thread", ledgerActor(actor), { id: thread.id, agent, title: thread.title });
    }
    const message = insertMessage({ threadId: thread.id, role: "user", actor, text });
    const t = now();
    const job = { id: uuid(), threadId: thread.id, messageId: message.id, agent, kind };
    db.prepare("INSERT INTO jobs(id,threadId,messageId,agent,kind,status,created,updated) VALUES(?,?,?,?,?,?,?,?)")
      .run(job.id, thread.id, message.id, agent, kind, "queued", t, t);
    db.prepare("UPDATE thread_messages SET jobId=? WHERE id=?").run(job.id, message.id);
    append("agent.job", ledgerActor(actor), { jobId: job.id, threadId: thread.id, agent, kind, from: null, to: "queued" });
    return { threadId: thread.id, messageId: message.id, jobId: job.id };
  });
}

/**
 * Move a job from one of `from` to `to`, with optional column changes, and record it.
 * Returns the updated job, or null when the job was not in one of `from` (someone else moved it).
 */
export function transition(jobId, from, to, { patch = {}, by = "kernel", reason } = {}) {
  const froms = Array.isArray(from) ? from : [from];
  if (!JOB_STATES.includes(to)) throw Error(`unknown job state ${to}`);
  for (const f of froms) if (!TRANSITIONS[f]?.includes(to)) throw Error(`a job cannot go from ${f} to ${to}`);
  return tx(() => {
    const row = get("SELECT * FROM jobs WHERE id=?", jobId);
    if (!row || !froms.includes(row.status)) return null;
    const t = now();
    const cols = { ...patch, status: to, updated: t };
    if (to === "running" && !row.started) cols.started = t;
    if (FINAL_STATES.includes(to)) cols.finished = t;
    for (const key of ["checkpoint", "seen", "pending"]) if (key in cols && cols[key] !== null && typeof cols[key] !== "string") cols[key] = JSON.stringify(cols[key]);
    const keys = Object.keys(cols);
    db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`).run(...keys.map((k) => cols[k] ?? null), jobId);
    const record = { jobId, threadId: row.threadId, agent: row.agent, from: row.status, to };
    if (reason) record.reason = String(reason).slice(0, 500);
    if (cols.approvalId) record.approvalId = cols.approvalId;
    if (to === "failed" && cols.error) record.error = String(cols.error).slice(0, 500);
    append("agent.job", ledgerActor(by), record);
    return parseJob(get("SELECT * FROM jobs WHERE id=?", jobId));
  });
}

/** Save the message list after a completed tool round (only while the job is running). */
export function saveCheckpoint(jobId, { messages, rounds, calls, seen }) {
  return tx(() => {
    const text = JSON.stringify(messages);
    const res = db.prepare("UPDATE jobs SET checkpoint=?, rounds=?, calls=?, seen=?, updated=? WHERE id=? AND status='running'")
      .run(text, rounds, calls, JSON.stringify(seen), now(), jobId);
    if (Number(res.changes) === 0) return false;
    append("agent.job.checkpoint", "kernel", { jobId, rounds, calls, messages: messages.length, sha256: sha256(text) });
    return true;
  });
}

/** Finish a job with the model's answer: the reply message and the completed state, together. */
export function completeJob(jobId, text, { by = "kernel" } = {}) {
  return tx(() => {
    const row = get("SELECT * FROM jobs WHERE id=?", jobId);
    if (!row || row.status !== "running") return null;
    const message = insertMessage({ threadId: row.threadId, role: "assistant", actor: row.agent, text, jobId });
    const t = now();
    db.prepare("UPDATE jobs SET status='completed', result=?, pending=NULL, updated=?, finished=? WHERE id=?").run(text, t, t, jobId);
    append("agent.job", ledgerActor(by), { jobId, threadId: row.threadId, agent: row.agent, from: "running", to: "completed", messageId: message.id });
    return { job: parseJob(get("SELECT * FROM jobs WHERE id=?", jobId)), message };
  });
}

export function getJob(id) {
  return parseJob(get("SELECT * FROM jobs WHERE id=?", id));
}

export function listJobs({ status, agent, limit = 200 } = {}) {
  if (status && !JOB_STATES.includes(status)) throw Error(`unknown job state ${status}`);
  limit = Math.max(1, Math.min(1000, Number(limit) || 200));
  return all("SELECT * FROM jobs WHERE (?='' OR status=?) AND (?='' OR agent=?) ORDER BY created, rowid LIMIT ?",
    status || "", status || "", agent || "", agent || "", limit).map((r) => parseJob(r, { withCheckpoint: false }));
}

/** The oldest queued job of an agent. */
export function nextQueued(agent) {
  return parseJob(get("SELECT * FROM jobs WHERE agent=? AND status='queued' ORDER BY created, rowid LIMIT 1", agent));
}

export function jobWaitingOn(approvalId) {
  return parseJob(get("SELECT * FROM jobs WHERE approvalId=? AND status='waiting_approval'", approvalId));
}

export function listThreads({ limit = 200 } = {}) {
  limit = Math.max(1, Math.min(1000, Number(limit) || 200));
  return all("SELECT * FROM threads ORDER BY updated DESC LIMIT ?", limit);
}

export function getThread(id) {
  const thread = get("SELECT * FROM threads WHERE id=?", id);
  if (!thread) return null;
  return { ...thread, messages: all("SELECT * FROM thread_messages WHERE threadId=? ORDER BY seq", id) };
}

export function getMessage(id) {
  return get("SELECT * FROM thread_messages WHERE id=?", id) ?? null;
}

/** Messages of a thread before a given one, oldest first. */
export function messagesBefore(threadId, seq, limit = 12) {
  return all("SELECT * FROM thread_messages WHERE threadId=? AND seq<? ORDER BY seq DESC LIMIT ?", threadId, seq, limit).reverse();
}
