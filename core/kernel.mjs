import { validate, toJSONSchema } from "./schema.mjs";
import { canonical, sha256 } from "./util.mjs";
import { append as appendLedger } from "./ledger.mjs";
import { get } from "./store.mjs";
import { requireApproval } from "./approvals.mjs";
import { gate } from "./gate.mjs";

const tools = new Map();

export function defineOSTool(tool) {
  if (!tool || typeof tool !== "object") throw Error("Tool definition required");
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool.name)) throw Error(`Invalid tool name ${tool.name}`);
  if (!tool.inputSchema) throw Error(`${tool.name}: input schema required`);
  if (typeof tool.execute !== "function") throw Error(`${tool.name}: execute function required`);
  // read: no side effect; write: changes something here; idempotent: a write
  // that may be repeated safely; model: runs a model; external: reaches
  // outside this machine
  if (!["read", "write", "idempotent", "model", "external"].includes(tool.effect)) throw Error(`${tool.name}: invalid effect`);
  if (tool.pathsAre !== undefined && !["read", "written", "deleted"].includes(tool.pathsAre)) throw Error(`${tool.name}: invalid pathsAre`);
  if (tool.floor !== undefined && !["spend", "publish", "delete", "secrets", "send"].includes(tool.floor)) throw Error(`${tool.name}: invalid floor`);
  if (tools.has(tool.name)) throw Error(`Duplicate tool ${tool.name}`);
  tools.set(tool.name, Object.freeze({ ...tool, description: tool.description || "" }));
  return tool;
}

export function getTool(name) {
  return tools.get(name);
}

export function listTools() {
  return [...tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    effect: tool.effect,
    floor: tool.floor,
    inputSchema: toJSONSchema(tool.inputSchema),
    outputSchema: tool.outputSchema ? toJSONSchema(tool.outputSchema) : undefined,
  }));
}

export function actorCan(actor, name) {
  if (["operator", "kernel"].includes(actor)) return true;
  const row = get("SELECT body FROM agents WHERE id=?", actor);
  if (!row) return false;
  const agent = JSON.parse(row.body);
  // Deny by default: an agent holds exactly the tools its manifest lists. One
  // with no list holds none. Only the operator and the kernel are unrestricted.
  if (!Array.isArray(agent.defaultTools)) return false;
  return agent.defaultTools.includes(name);
}

export async function callTool(name, input = {}, context = {}) {
  const tool = tools.get(name);
  if (!tool) {
    const error = Error(`Unknown OS tool ${name}`);
    error.code = "tool/not-found";
    throw error;
  }
  const started = performance.now();
  let validated;
  try {
    validated = validate(tool.inputSchema, input ?? {}, "input");
  } catch (error) {
    error.code = "tool/invalid-input";
    error.tool = name;
    throw error;
  }
  const actor = context.actor || "operator";
  if (!actorCan(actor, name)) {
    appendLedger("tool.denied", actor, { tool: name, reason: "capability/not-in-agent-defaultTools" });
    const error = Error(`Agent ${actor} lacks capability for tool ${name}`);
    error.code = "tool/capability-denied";
    error.tool = name;
    throw error;
  }
  if (tool.requiresApproval) {
    // one gate, at the syscall boundary. the operator approves the exact
    // call arguments — approvalId itself is the key, not part of the approved payload
    const { approvalId, ...callArgs } = validated;
    try { requireApproval(validated.approvalId, `tool.${name}`, actor, callArgs); }
    catch (error) {
      appendLedger("tool.paused", actor, { tool: name, reason: error.message });
      error.code = "tool/approval-required";
      error.tool = name;
      throw error;
    }
  }
  // one gate for every caller: chat, jobs, routines, engines and outside agents
  // (control/policy.mjs via core/gate.mjs). The owner and the kernel pass.
  let decision;
  try {
    decision = gate(tool, validated, actor, { approvalId: context.approvalId });
  } catch (error) {
    // the gate's own refusals carry a code and are already recorded; an
    // approval that is invalid, spent, expired or for other arguments is
    // recorded here, so no refusal leaves the ledger silent
    if (!error.code) {
      error.code = "tool/approval-invalid";
      error.tool = name;
      appendLedger("tool.denied", actor, { tool: name, reason: String(error.message).slice(0, 500), approvalId: context.approvalId ?? null });
    }
    throw error;
  }
  appendLedger("tool.call", actor, { tool: name, input: validated, decision: decision.reason, ...(context.approvalId ? { approvalId: context.approvalId } : {}) });
  try {
    const result = await tool.execute(validated, {
      actor,
      requestId: context.requestId || "",
      tool: name,
    });
    if (tool.outputSchema) validate(tool.outputSchema, result, "output");
    const resultHash = sha256(canonical(result ?? null));
    const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
    appendLedger("tool.result", actor, { tool: name, resultHash, durationMs, ok: true });
    return { ok: true, tool: name, result, resultHash, durationMs };
  } catch (error) {
    if (!error.code) error.code = "tool/execution-failed";
    error.tool = name;
    appendLedger("tool.error", actor, { tool: name, code: error.code, message: String(error.message || error).slice(0, 500) });
    throw error;
  }
}

export function clearToolsForTests() {
  tools.clear();
}
