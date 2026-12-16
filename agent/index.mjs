// The agent runtime: threads, jobs, the turn loop, approvals, recovery and skills.
//
//   const runtime = createRuntime({ engineFor, skillsDir, workspace, allowSkills });
//
// Every tool call a model asks for is made with callTool(name, args, { actor: agentId, approvalId })
// from core/kernel.mjs, so the gate decides each one. Nothing here runs a tool any other way.

import { EventEmitter } from "node:events";
import { defineOSTool, getTool, listTools } from "../core/kernel.mjs";
import { getApproval } from "../core/approvals.mjs";
import { getAgent } from "../core/agents.mjs";
import { append } from "../core/ledger.mjs";
import { t } from "../core/schema.mjs";
import * as store from "./store.mjs";
import { runLoop, LIMITS } from "./loop.mjs";
import { loadSkills, readSkillToolDefinition } from "./skills.mjs";
import { buildSystemPrompt } from "./prompt.mjs";

// read_skill is one tool in the kernel's registry for the whole process; it reads the catalogue of
// the runtime created last.
let activeSkills = null;
function ensureReadSkillTool() {
  if (!getTool("read_skill")) defineOSTool(readSkillToolDefinition(() => activeSkills, t));
}

const HISTORY_MESSAGES = 12;

/**
 * @param {object} o
 * @param {(agentId: string) => object} o.engineFor   the engine for an agent
 * @param {string} [o.skillsDir]     folder of SKILL.md folders (searched two levels deep)
 * @param {string} [o.workspace]     folder whose AGENTS.md goes into prompts (else the agent's own)
 * @param {string[]} [o.allowSkills] skills the owner allows although the skill guard flags them
 * @param {object} [o.limits]        overrides of agent/loop.mjs LIMITS (tests, small models)
 */
export function createRuntime({ engineFor, skillsDir, workspace, allowSkills = [], limits = {} } = {}) {
  if (typeof engineFor !== "function") throw Error("createRuntime needs engineFor(agentId)");
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const emit = (ev) => events.emit("event", ev);
  const pumps = new Map(); // agent -> promise of its running queue
  const controllers = new Map(); // jobId -> AbortController
  let skills = loadSkills({ skillsDir, allowSkills });
  activeSkills = skills;
  ensureReadSkillTool();

  const jobEvent = (job, from) => emit({ type: "job", threadId: job.threadId, jobId: job.id, agent: job.agent, status: job.status, from });
  const move = (jobId, from, to, opts) => {
    const before = store.getJob(jobId);
    const job = store.transition(jobId, from, to, opts);
    if (job) jobEvent(job, before?.status ?? null);
    return job;
  };

  function offeredTools(agent) {
    const allowed = new Set(Array.isArray(agent.defaultTools) ? agent.defaultTools : []);
    return listTools().filter((tool) => allowed.has(tool.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  function initialMessages(job) {
    const message = store.getMessage(job.messageId);
    if (!message) throw Error(`the message of job ${job.id} is missing`);
    if (job.kind === "task") {
      return [{ role: "user", content: `Background job. Work through it step by step with your tools, then report the result briefly.\n\n${message.text}` }];
    }
    const history = store.messagesBefore(job.threadId, message.seq, HISTORY_MESSAGES)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role, content: m.text }));
    return [...history, { role: "user", content: message.text }];
  }

  async function execute(queued) {
    const job = move(queued.id, "queued", "running");
    if (!job) return;
    const controller = new AbortController();
    controllers.set(job.id, controller);
    const ctx = { threadId: job.threadId, jobId: job.id };
    try {
      const agent = getAgent(job.agent);
      if (!agent) throw Error(`agent ${job.agent} is not registered`);
      const engine = engineFor(agent.id);
      if (!engine || typeof engine.turn !== "function") throw Error(`no engine for agent ${agent.id}`);
      const tools = offeredTools(agent);
      const message = store.getMessage(job.messageId);
      const invoked = skills.mentionBlock(message?.text ?? "", { actor: agent.id });
      const system = buildSystemPrompt({ agent, skills, workspace, invoked: invoked.text, toolNames: tools.map((x) => x.name) });
      const state = job.checkpoint
        ? { messages: job.checkpoint, rounds: job.rounds, calls: job.calls, seen: job.seen, pending: job.pending }
        : { messages: initialMessages(job), rounds: 0, calls: 0, seen: [] };

      const outcome = await runLoop({
        engine, system, tools, agentId: agent.id, kind: job.kind, state, signal: controller.signal, limits,
        emit: (ev) => emit({ ...ctx, ...ev }),
        checkpoint: (snap) => store.saveCheckpoint(job.id, snap),
      });

      if (outcome.status === "completed") {
        const done = store.completeJob(job.id, outcome.text);
        if (done) {
          emit({ type: "message", ...ctx, message: done.message });
          jobEvent(done.job, "running");
        }
      } else if (outcome.status === "waiting") {
        const waiting = move(job.id, "running", "waiting_approval", {
          patch: {
            approvalId: outcome.approvalId, pending: outcome.pending,
            checkpoint: outcome.state.messages, rounds: outcome.state.rounds, calls: outcome.state.calls, seen: outcome.state.seen,
          },
        });
        if (waiting) emit({ type: "approval", ...ctx, approvalId: outcome.approvalId, tool: outcome.pending.call.name, args: outcome.pending.call.args });
      } else if (outcome.status === "failed") {
        move(job.id, "running", "failed", { patch: { error: outcome.error } });
      }
      // cancelled: cancelJob already moved it
    } catch (error) {
      move(job.id, "running", "failed", { patch: { error: String(error?.message ?? error).slice(0, 2000) } });
    } finally {
      controllers.delete(job.id);
    }
  }

  /** Run an agent's queued jobs one at a time; agents run side by side. */
  function kick(agent) {
    if (pumps.has(agent)) return pumps.get(agent);
    const p = (async () => {
      try {
        for (let next = store.nextQueued(agent); next; next = store.nextQueued(agent)) await execute(next);
      } finally {
        pumps.delete(agent);
      }
    })();
    pumps.set(agent, p);
    return p;
  }

  function postMessage({ threadId, agent, text, actor = "operator", kind = "reply" } = {}) {
    // by name, before the registry: the kernel and the owner pass the gate unasked,
    // so a job running as either would run every tool call unasked
    if (agent === "kernel" || agent === "operator") throw Error(`${agent} does not take messages; only agents do`);
    if (!getAgent(agent)) throw Error(`agent ${agent} is not registered`);
    const ids = store.postMessage({ threadId, agent, text, actor, kind });
    const job = store.getJob(ids.jobId);
    const message = store.getMessage(ids.messageId);
    emit({ type: "message", threadId: ids.threadId, jobId: ids.jobId, message });
    jobEvent(job, null);
    kick(agent);
    return ids;
  }

  function cancelJob(id, { by = "operator" } = {}) {
    const job = store.getJob(id);
    if (!job) return { cancelled: false, reason: "no such job" };
    if (store.FINAL_STATES.includes(job.status)) return { cancelled: false, reason: `the job is ${job.status}` };
    const moved = move(id, job.status, "cancelled", { by, reason: "cancelled by the owner" });
    if (!moved) return { cancelled: false, reason: "the job changed state; try again" };
    controllers.get(id)?.abort(Object.assign(new Error("job cancelled"), { name: "AbortError" }));
    return { cancelled: true };
  }

  /** Called after the owner decides an approval; a job waiting on it continues. */
  function onApprovalDecided(approvalId) {
    const job = store.jobWaitingOn(approvalId);
    if (!job) return { resumed: false, reason: "no job waits on this approval" };
    const approval = getApproval(approvalId);
    if (approval?.status === "pending") return { resumed: false, reason: "the approval is still pending" };
    const decision = approval ? approval.status : "missing";
    const moved = move(job.id, "waiting_approval", "queued", { patch: { pending: { ...job.pending, decision }, approvalId: null }, reason: `approval ${approvalId} ${decision}` });
    if (!moved) return { resumed: false, reason: "the job changed state" };
    kick(job.agent);
    return { resumed: true, jobId: job.id, decision };
  }

  /**
   * At start: a job left running goes to review (never replayed); a job waiting on an approval
   * keeps waiting (or continues, if the owner decided while the system was down); queued jobs run.
   */
  function recover() {
    const out = { review: [], waiting: [], resumed: [], queued: [] };
    for (const job of store.listJobs({ status: "running", limit: 1000 })) {
      if (controllers.has(job.id)) continue; // running in this process right now
      if (move(job.id, "running", "review", { reason: "the system stopped while this job was running; it is not replayed" })) out.review.push(job.id);
    }
    for (const job of store.listJobs({ status: "waiting_approval", limit: 1000 })) {
      const approval = job.approvalId ? getApproval(job.approvalId) : null;
      if (approval && approval.status !== "pending") { if (onApprovalDecided(job.approvalId).resumed) out.resumed.push(job.id); }
      else out.waiting.push(job.id);
    }
    const agents = new Set();
    for (const job of store.listJobs({ status: "queued", limit: 1000 })) { out.queued.push(job.id); agents.add(job.agent); }
    for (const agent of agents) kick(agent);
    append("agent.recover", "kernel", { review: out.review.length, waiting: out.waiting.length, resumed: out.resumed.length, queued: out.queued.length });
    return out;
  }

  /** Resolves when no agent has a job running in this runtime. */
  async function idle() {
    while (pumps.size) await Promise.allSettled([...pumps.values()]);
  }

  function reloadSkills() {
    skills = loadSkills({ skillsDir, allowSkills });
    activeSkills = skills;
    return skills;
  }

  return {
    events,
    postMessage,
    listThreads: () => store.listThreads(),
    getThread: (id) => store.getThread(id),
    listJobs: ({ status } = {}) => store.listJobs({ status }),
    getJob: (id) => store.getJob(id),
    cancelJob,
    onApprovalDecided,
    recover,
    idle,
    get skills() { return skills; },
    reloadSkills,
    limits: { ...LIMITS, ...limits },
  };
}

export { LIMITS } from "./loop.mjs";
