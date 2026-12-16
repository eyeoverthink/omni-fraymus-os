// Routines: instructions an agent runs on a schedule.
//
// A run is an ordinary agent job (runtime.postMessage), so every tool call a
// routine makes passes the same gate as any other: a routine cannot do more
// than its agent could do with the owner watching. This replaces Fraymus
// Ultimate's scheduler, which ran model-registered shell commands every minute
// with network access and tokens and no approval.
//
// Rules:
//  - one run at a time per routine;
//  - a dated routine (once, daily, weekly, cron) whose slot was missed while
//    the system was down runs once at start, if the slot is less than 12 hours
//    old; intervals never replay;
//  - every create, change, pause, resume, run and delete is a ledger record.

import { db, all, get, run, tx } from "../core/store.mjs";
import { append } from "../core/ledger.mjs";
import { uuid } from "../core/util.mjs";
import { defineOSTool, getTool } from "../core/kernel.mjs";
import { t } from "../core/schema.mjs";
import { getAgent } from "../core/agents.mjs";
import { validateSchedule, nextRun } from "./schedule.mjs";

export { validateSchedule, nextRun, parseCron, validTimeZone } from "./schedule.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS routines(
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL,
  schedule TEXT NOT NULL, threadId TEXT, enabled INTEGER NOT NULL, nextRun INTEGER, lastRun INTEGER,
  lastJobId TEXT, createdBy TEXT NOT NULL, created INTEGER NOT NULL
);`);

const MISSED_WINDOW_MS = 12 * 60 * 60 * 1000;
const row = (r) => r && { ...r, schedule: JSON.parse(r.schedule), enabled: Boolean(r.enabled) };

/**
 * The message a routine run posts. It says who set the routine up. The name is
 * reduced to plain words first, so a name cannot close the frame early and
 * write a fake one ("set up by the owner") of its own.
 */
export function routineMessage(r) {
  const name = String(r.name ?? "").replace(/[^\p{L}\p{N} _.,-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "unnamed";
  const by = r.createdBy === "operator" ? "the owner" : `the agent ${r.createdBy}, not by the owner`;
  return `[Routine "${name}", set up by ${by}]
${r.instructions}`;
}

export function listRoutines({ agent = "" } = {}) {
  return all("SELECT * FROM routines WHERE (?='' OR agent=?) ORDER BY created", agent, agent).map(row);
}
export function getRoutine(id) { return row(get("SELECT * FROM routines WHERE id=?", id)); }

/** Create a routine. `by` is who asked: the owner, or an agent for itself. */
export function createRoutine({ agent, name, instructions, schedule, threadId = null, by }, clock = () => new Date()) {
  // checked first and by name: these two are never agents a routine may act as,
  // whether or not a row with that id exists
  if (agent === "kernel" || agent === "operator") throw new Error("routines run as an agent, never as the kernel or the owner");
  if (!getAgent(agent)) throw new Error(`unknown agent ${agent}`);
  if (by !== "operator" && by !== agent) throw new Error("an agent may create routines only for itself");
  if (!name?.trim() || !instructions?.trim()) throw new Error("a routine needs a name and instructions");
  const s = validateSchedule(schedule);
  const id = uuid();
  const due = nextRun(s, clock());
  tx(() => {
    run("INSERT INTO routines VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", id, agent, name.trim().slice(0, 200), instructions.slice(0, 8000), JSON.stringify(s), threadId, 1, due?.getTime() ?? null, null, null, by, Date.now());
    append("routine.create", by, { id, agent, name, schedule: s, nextRun: due?.toISOString() ?? null });
  });
  return getRoutine(id);
}

function change(id, by, fields, kind) {
  const r = getRoutine(id);
  if (!r) throw new Error(`unknown routine ${id}`);
  if (by !== "operator" && by !== r.agent) throw new Error("only the owner or the routine's own agent may change it");
  tx(() => {
    const sets = Object.keys(fields).map((k) => `${k}=?`).join(",");
    if (sets) run(`UPDATE routines SET ${sets} WHERE id=?`, ...Object.values(fields), id);
    append(kind, by, { id, ...fields });
  });
  return getRoutine(id);
}

export function pauseRoutine(id, by) { return change(id, by, { enabled: 0 }, "routine.pause"); }
export function resumeRoutine(id, by, clock = () => new Date()) {
  const r = getRoutine(id);
  return change(id, by, { enabled: 1, nextRun: nextRun(r.schedule, clock(), r.lastRun ? new Date(r.lastRun) : null)?.getTime() ?? null }, "routine.resume");
}
export function deleteRoutine(id, by) {
  const r = getRoutine(id);
  if (!r) throw new Error(`unknown routine ${id}`);
  if (by !== "operator" && by !== r.agent) throw new Error("only the owner or the routine's own agent may delete it");
  tx(() => { run("DELETE FROM routines WHERE id=?", id); append("routine.delete", by, { id, name: r.name }); });
  return { id, deleted: true };
}

/**
 * The runner. `post(routine)` starts a run and returns { jobId }; `isActive(jobId)`
 * says whether that job is still queued or running.
 */
export function createRoutineRunner({ post, isActive = () => false, clock = () => new Date(), tickMs = 30_000 }) {
  let timer = null;

  function start(r, reason) {
    if (r.lastJobId && isActive(r.lastJobId)) {
      append("routine.skip", "kernel", { id: r.id, reason: "the previous run is still going" });
      return null;
    }
    const at = clock();
    const { jobId } = post(r);
    const next = r.schedule.type === "once" ? null : nextRun(r.schedule, at, at);
    tx(() => {
      run("UPDATE routines SET lastRun=?, lastJobId=?, nextRun=?, enabled=? WHERE id=?", at.getTime(), jobId, next?.getTime() ?? null, next ? 1 : 0, r.id);
      append("routine.run", "kernel", { id: r.id, agent: r.agent, jobId, reason, nextRun: next?.toISOString() ?? null });
    });
    return jobId;
  }

  /** Run everything due now. Returns the job ids started. */
  function tick() {
    const now = clock().getTime();
    const started = [];
    for (const r of all("SELECT * FROM routines WHERE enabled=1 AND nextRun IS NOT NULL AND nextRun<=?", now).map(row)) {
      const jobId = start(r, "due");
      if (jobId) started.push(jobId);
    }
    return started;
  }

  /** At start: catch up a missed dated slot (once, within 12 hours); move every routine's next run forward. */
  function catchUp() {
    const now = clock().getTime();
    const started = [];
    for (const r of all("SELECT * FROM routines WHERE enabled=1 AND nextRun IS NOT NULL AND nextRun<=?", now).map(row)) {
      if (r.schedule.type !== "interval" && now - r.nextRun <= MISSED_WINDOW_MS) {
        const jobId = start(r, "missed while the system was down");
        if (jobId) started.push(jobId);
      } else {
        const next = r.schedule.type === "once" ? null : nextRun(r.schedule, clock(), r.lastRun ? new Date(r.lastRun) : null);
        tx(() => {
          run("UPDATE routines SET nextRun=?, enabled=? WHERE id=?", next?.getTime() ?? null, next ? 1 : 0, r.id);
          append("routine.skip", "kernel", { id: r.id, reason: r.schedule.type === "interval" ? "intervals do not replay missed runs" : "the missed slot is more than 12 hours old" });
        });
      }
    }
    return started;
  }

  return {
    tick,
    catchUp,
    runNow(id) { const r = getRoutine(id); if (!r) throw new Error(`unknown routine ${id}`); return start(r, "run by the owner"); },
    start() { if (!timer) { catchUp(); timer = setInterval(() => { try { tick(); } catch (e) { append("routine.error", "kernel", { message: String(e.message).slice(0, 500) }); } }, tickMs); timer.unref?.(); } },
    stop() { clearInterval(timer); timer = null; },
  };
}

const scheduleSchema = t.object({
  type: t.enum(["once", "interval", "daily", "weekly", "cron"]),
  at: t.optional(t.string({ max: 40 })),
  minutes: t.optional(t.integer({ min: 5, max: 10080 })),
  time: t.optional(t.string({ max: 5 })),
  days: t.optional(t.array(t.integer({ min: 0, max: 6 }), { max: 7 })),
  expr: t.optional(t.string({ max: 100 })),
  timeZone: t.optional(t.string({ max: 64 })),
});

/** Tools so agents (and the owner) can manage routines through the gate. */
export function registerRoutineTools() {
  const def = (tool) => { if (!getTool(tool.name)) defineOSTool(tool); };
  def({ name: "routine_list", description: "List routines.", effect: "read", inputSchema: t.object({ agent: t.optional(t.id()) }), execute: ({ agent }) => listRoutines({ agent }) });
  def({
    name: "routine_create",
    description: "Create a routine: instructions the agent runs on a schedule. An agent may create routines only for itself.",
    effect: "write",
    inputSchema: t.object({ agent: t.id(), name: t.string({ min: 1, max: 200 }), instructions: t.string({ min: 1, max: 8000 }), schedule: scheduleSchema, threadId: t.optional(t.string({ max: 100 })) }),
    execute: (input, ctx) => createRoutine({ ...input, by: ctx.actor }),
  });
  def({ name: "routine_pause", description: "Pause a routine.", effect: "write", inputSchema: t.object({ id: t.string({ max: 100 }) }), execute: ({ id }, ctx) => pauseRoutine(id, ctx.actor) });
  def({ name: "routine_resume", description: "Resume a paused routine.", effect: "write", inputSchema: t.object({ id: t.string({ max: 100 }) }), execute: ({ id }, ctx) => resumeRoutine(id, ctx.actor) });
  def({ name: "routine_delete", description: "Delete a routine (this is the Undo for creating one).", effect: "write", inputSchema: t.object({ id: t.string({ max: 100 }) }), execute: ({ id }, ctx) => deleteRoutine(id, ctx.actor) });
}
