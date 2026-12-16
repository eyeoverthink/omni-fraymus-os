// The turn loop: model -> tool calls -> each call through the gate -> results back -> model again.
//
// Behaviour ported from Fraymus Ultimate (the owner's code, Apache-2.0):
//   admin/app/utils/agent_tools/agent_loop.ts   tool rounds capped, then one final model call with
//     no tools offered so the job still ends with an answer; tool results cut to 4,000 characters
//   admin/app/utils/duet/engine.ts              6 rounds for a reply job, 12 for a task job; at most
//     24 tool calls per job; a checkpoint after each finished round so a job can continue
//   admin/app/utils/agent_tools/context_budget.ts  before each model call, when the prompt would not
//     fit, the oldest tool results become one-line stubs, then the newest is cut
// Changed here: every call goes through callTool (core/kernel.mjs) as the agent, so the gate decides
// it; a call that needs the owner's approval suspends the job (it is not held open in memory); the
// 24-call cap does not fail the job: calls past it are not run, the model is told, and the final
// no-tools call follows; an identical repeated call (same tool, same canonical arguments) is not run
// a second time; the engine reporting stop "error" fails the job with that error.

import { callTool } from "../core/kernel.mjs";
import { canonical } from "../core/util.mjs";

export const LIMITS = Object.freeze({
  roundsReply: 6,
  roundsTask: 12,
  maxCalls: 24,
  maxResultChars: 4000,
  maxSkillResultChars: 32 * 1024,
  contextTokens: 24000,
});

export const TRIMMED_MARKER = "[older tool result removed to fit the context window";

/** Estimate tokens for a list of strings: about four characters per token. */
export const estimateTokens = (texts) => Math.ceil(texts.reduce((n, s) => n + s.length, 0) / 4);

export function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...[truncated ${text.length - max} characters]`;
}

const contentOf = (m) => String(m.content ?? "") + (m.toolCalls ? JSON.stringify(m.toolCalls) : "");

/**
 * Keep the prompt inside `maxTokens`: oldest tool results become stubs first, then the newest is
 * cut (never below 1,500 characters). Returns new message objects; the input is not changed.
 */
export function fitToBudget(messages, maxTokens, fixed = [], estimate = estimateTokens) {
  const out = messages.map((m) => ({ ...m }));
  const cost = () => estimate([...fixed, ...out.map(contentOf)]);
  let tokens = cost();
  let trimmed = 0;
  if (tokens <= maxTokens) return { messages: out, trimmed, tokens };
  const toolIdx = out.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  for (const i of toolIdx.slice(0, -1)) {
    if (tokens <= maxTokens) break;
    const c = String(out[i].content ?? "");
    if (c.startsWith(TRIMMED_MARKER)) continue;
    out[i].content = `${TRIMMED_MARKER}; it was ${c.length} characters from ${out[i].name ?? "a tool"}]`;
    trimmed++;
    tokens = cost();
  }
  const last = toolIdx.at(-1);
  if (tokens > maxTokens && last !== undefined) {
    const c = String(out[last].content ?? "");
    const keep = Math.max(1500, c.length - (tokens - maxTokens) * 4 - 200);
    if (keep < c.length && !c.startsWith(TRIMMED_MARKER)) {
      out[last].content = `${c.slice(0, keep)}\n...[cut to fit the context window]`;
      trimmed++;
      tokens = cost();
    }
  }
  return { messages: out, trimmed, tokens };
}

const callKey = (name, args) => {
  try { return `${name}\u0000${canonical(args ?? {})}`; } catch { return `${name}\u0000${JSON.stringify(args ?? {})}`; }
};

function resultText(result) {
  if (typeof result === "string") return result;
  if (result === undefined) return "(no result)";
  try { return JSON.stringify(result); } catch { return String(result); }
}

/** What the model reads when a call did not produce a result. Returns null for "wait for the owner". */
function errorText(error, name, agentId) {
  switch (error?.code) {
    case "tool/refused":
      return `Refused: the system refused this ${name} call (${error.message}). It was not run.`;
    case "tool/capability-denied":
      return `Not allowed: agent ${agentId} may not use the tool ${name}. It was not run.`;
    case "tool/not-found":
      return `Error: there is no tool named "${name}". It was not run.`;
    case "tool/invalid-input":
      return `Error: invalid arguments for ${name}: ${error.message}. It was not run.`;
    case "tool/approval-required":
      return `Not run: ${name} needs the owner's approval and none could be requested (${error.message}).`;
    default:
      return `Error: the ${name} tool failed: ${String(error?.message ?? error).slice(0, 1000)}`;
  }
}

/**
 * Run (or continue) one job's loop.
 *
 * @param {object} o
 * @param {object} o.engine        an engine (engines/engine.mjs)
 * @param {string} o.system        the system prompt
 * @param {Array}  o.tools         tools offered: [{ name, description, inputSchema }]
 * @param {string} o.agentId       the actor every call is made as
 * @param {string} o.kind          "reply" | "task"
 * @param {object} o.state         { messages, rounds, calls, seen: string[], pending? }
 *                                 pending: { call, rest, approvalId, decision } when resuming
 * @param {AbortSignal} o.signal
 * @param {function} o.emit        (event) => void
 * @param {function} o.checkpoint  ({ messages, rounds, calls, seen }) => void, after each round
 * @param {object} [o.limits]
 * @returns {Promise<{ status: "completed", text } | { status: "failed", error }
 *   | { status: "cancelled" } | { status: "waiting", approvalId, pending, state }>}
 */
export async function runLoop(o) {
  const limits = { ...LIMITS, ...(o.limits ?? {}) };
  const maxRounds = o.kind === "task" ? limits.roundsTask : limits.roundsReply;
  const state = {
    messages: [...(o.state.messages ?? [])],
    rounds: o.state.rounds ?? 0,
    calls: o.state.calls ?? 0,
    seen: new Set(o.state.seen ?? []),
  };
  const emit = o.emit ?? (() => {});
  const aborted = () => o.signal?.aborted;
  const snapshot = () => ({ messages: state.messages, rounds: state.rounds, calls: state.calls, seen: [...state.seen] });

  const offeredNames = new Set((o.tools ?? []).map((t) => t.name));
  async function runOne(call, { approvalId } = {}) {
    const name = String(call.name ?? "");
    const args = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
    // only the tools this job offered may be called, whatever the model writes
    if (!offeredNames.has(name)) {
      emit({ type: "tool", phase: "result", name, ok: false, summary: "not a tool offered to this job; not run" });
      return { content: `Not run: ${name} is not one of the tools available to you.` };
    }
    if (!approvalId) {
      const key = callKey(name, args);
      if (state.seen.has(key)) {
        emit({ type: "tool", phase: "result", name, ok: false, summary: "identical call already made; not run again" });
        return { content: `Not run: this exact call (${name} with the same arguments) was already made earlier in this job. Use its result above instead of repeating it.` };
      }
      if (state.calls >= limits.maxCalls) {
        emit({ type: "tool", phase: "result", name, ok: false, summary: `call budget of ${limits.maxCalls} spent; not run` });
        return { content: `Not run: this job has used its budget of ${limits.maxCalls} tool calls. Answer with what you have.` };
      }
      state.seen.add(key);
      state.calls++;
    }
    emit({ type: "tool", phase: "call", name, args, approvalId: approvalId ?? null });
    try {
      const out = await callTool(name, args, { actor: o.agentId, ...(approvalId ? { approvalId } : {}) });
      const max = name === "read_skill" ? limits.maxSkillResultChars : limits.maxResultChars;
      emit({ type: "tool", phase: "result", name, ok: true, summary: `${name} ran`, resultHash: out.resultHash });
      return { content: truncate(resultText(out.result), max) };
    } catch (error) {
      if (error?.code === "tool/approval-required" && error.approvalId) return { wait: error.approvalId };
      emit({ type: "tool", phase: "result", name, ok: false, summary: `${error?.code ?? "error"}: ${String(error?.message ?? error).slice(0, 200)}` });
      return { content: truncate(errorText(error, name, o.agentId), limits.maxResultChars) };
    }
  }

  /** Run calls in order; on a call that must wait, stop and say which and what is left. */
  async function runCalls(calls) {
    for (let i = 0; i < calls.length; i++) {
      if (aborted()) return { cancelled: true };
      const call = calls[i];
      const r = await runOne(call);
      if (r.wait) return { wait: { approvalId: r.wait, call, rest: calls.slice(i + 1) } };
      state.messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: r.content });
    }
    if (aborted()) return { cancelled: true };
    state.rounds++;
    o.checkpoint?.(snapshot());
    return {};
  }

  const waiting = (w) => ({
    status: "waiting",
    approvalId: w.approvalId,
    pending: { call: w.call, rest: w.rest, approvalId: w.approvalId },
    state: snapshot(),
  });

  // Continue a job that waited for the owner: the pending call first, then the rest of its round.
  if (o.state.pending) {
    const { call, rest = [], approvalId, decision } = o.state.pending;
    let content;
    if (decision === "approved") {
      const r = await runOne(call, { approvalId });
      if (r.wait) return waiting({ approvalId: r.wait, call, rest });
      content = r.content;
    } else {
      content = `Not run: the owner did not allow this ${call.name} call (${decision || "denied"}). Do not try it again; carry on without it or explain what you could not do.`;
      emit({ type: "tool", phase: "result", name: call.name, ok: false, summary: `owner ${decision || "denied"}` });
    }
    state.messages.push({ role: "tool", toolCallId: call.id, name: call.name, content });
    const r = await runCalls(rest);
    if (r.cancelled) return { status: "cancelled" };
    if (r.wait) return waiting(r.wait);
  }

  const fixedCost = [o.system ?? "", JSON.stringify(o.tools ?? [])];
  for (;;) {
    if (aborted()) return { status: "cancelled" };
    const last = state.rounds >= maxRounds || state.calls >= limits.maxCalls;
    const offered = last ? [] : (o.tools ?? []);
    const fit = fitToBudget(state.messages, limits.contextTokens, fixedCost);
    state.messages = fit.messages;
    if (fit.trimmed) emit({ type: "tool", phase: "note", name: "context", summary: `shortened ${fit.trimmed} tool result${fit.trimmed === 1 ? "" : "s"} to fit the context budget (${limits.contextTokens} tokens)` });

    let text = "";
    const toolCalls = [];
    let done = null;
    try {
      for await (const ev of o.engine.turn({ system: o.system, messages: state.messages, tools: offered, signal: o.signal })) {
        if (aborted()) return { status: "cancelled" };
        if (ev.type === "text") { text += ev.text ?? ""; emit({ type: "text", text: ev.text ?? "" }); }
        else if (ev.type === "tool_call") toolCalls.push({ id: ev.id ?? `call_${state.calls + toolCalls.length + 1}`, name: ev.name, args: ev.args ?? {} });
        else if (ev.type === "done") { done = ev; break; }
      }
    } catch (error) {
      if (aborted()) return { status: "cancelled" };
      return { status: "failed", error: `engine error: ${String(error?.message ?? error)}` };
    }
    if (aborted()) return { status: "cancelled" };
    if (!done) return { status: "failed", error: "the engine ended without a done event" };
    if (done.stop === "error") return { status: "failed", error: `engine error: ${String(done.error?.message ?? done.error ?? "unknown")}` };

    if (!offered.length || toolCalls.length === 0) {
      const answer = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (!answer) return { status: "failed", error: "the model returned no answer" };
      return { status: "completed", text: answer, rounds: state.rounds, calls: state.calls };
    }

    state.messages.push({ role: "assistant", content: text, toolCalls });
    const r = await runCalls(toolCalls);
    if (r.cancelled) return { status: "cancelled" };
    if (r.wait) return waiting(r.wait);
  }
}
