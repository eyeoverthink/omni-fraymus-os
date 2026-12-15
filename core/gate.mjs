// The gate: every tool call by an agent is decided here before it runs.
//
// The owner ("operator") acting in person is not gated: the owner is the one
// who approves. The kernel acting on its own behalf is not gated either.
// Every other actor is an agent, and its call is decided by control/policy.mjs
// from the call itself, the agent's mode, its cert level and the owner's
// grants. Nothing a model writes is an input to the decision.
//
//   run     the call proceeds and is recorded
//   ask     an approval request is created for these exact arguments; the
//           call does not run. When the owner approves, the same call is made
//           again with that approval's id, and runs once.
//   refuse  the call is recorded as refused and does not run

import { db, all, get, run } from "./store.mjs";
import { append } from "./ledger.mjs";
import { now, canonical, sha256 } from "./util.mjs";
import { requestApproval, requireApproval } from "./approvals.mjs";
import { getAgent } from "./agents.mjs";
import { certLadder } from "./agencygate.mjs";
import { decide, grantKey, MODES } from "../control/policy.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS grants(
  key TEXT NOT NULL, agent TEXT NOT NULL, created INTEGER NOT NULL, createdBy TEXT NOT NULL,
  PRIMARY KEY(key, agent)
);`);

const UNGATED = new Set(["operator", "kernel"]);

export function listGrants(agent = "") {
  return all("SELECT * FROM grants WHERE (?='' OR agent=?) ORDER BY created", agent, agent);
}

/** An "always allow" for one exact key, for one agent. Floors are never covered. */
export function addGrant({ key, agent, by = "operator" }) {
  if (by !== "operator") throw Error("only the owner can grant");
  if (typeof key !== "string" || !/^(tool|shell|host):[^\s]{1,200}( [^\s]{1,100})?$/.test(key)) throw Error("invalid grant key");
  if (!getAgent(agent)) throw Error(`unknown agent ${agent}`);
  run("INSERT OR IGNORE INTO grants VALUES(?,?,?,?)", key, agent, now(), by);
  append("grant.add", by, { key, agent });
  return { key, agent };
}

export function revokeGrant({ key, agent, by = "operator" }) {
  if (by !== "operator") throw Error("only the owner can revoke");
  const res = run("DELETE FROM grants WHERE key=? AND agent=?", key, agent);
  append("grant.revoke", by, { key, agent, existed: Number(res.changes) > 0 });
  return { key, agent, revoked: Number(res.changes) > 0 };
}

/** The agent's policy context: its mode, its earned cert level, its grants, its workspace. */
export function policyContext(actor) {
  const agent = getAgent(actor);
  const mode = MODES.includes(agent?.mode) ? agent.mode : "ask";
  let certLevel = 0;
  try { certLevel = certLadder(actor)?.level ?? 0; } catch { certLevel = 0; }
  const grants = new Set(all("SELECT key FROM grants WHERE agent=?", actor).map((r) => r.key));
  return { mode, certLevel, grants, workspace: agent?.workspace ?? process.env.OMNI_WORKSPACE ?? null };
}

/**
 * Decide and enforce. Returns the decision when the call may run; throws an
 * error with code tool/refused or tool/approval-required otherwise.
 */
export function gate(tool, args, actor, { approvalId } = {}) {
  if (UNGATED.has(actor)) return { action: "run", reason: "the owner or the kernel" };
  const context = policyContext(actor);
  const call = { tool: tool.name, effect: tool.effect, floor: tool.floor, args };
  const decision = decide(call, context);
  const argsHash = sha256(canonical(args ?? {}));

  if (decision.action === "refuse") {
    append("tool.refused", actor, { tool: tool.name, reason: decision.reason, argsHash, mode: decision.mode });
    throw Object.assign(new Error(decision.reason), { code: "tool/refused", tool: tool.name, decision });
  }
  // Two kinds of tool need no second approval from the gate: one that only
  // records a request for the owner to decide (asking cannot need asking), and
  // one that already demands its own approval for these exact arguments.
  if (decision.action === "ask" && (tool.recordsRequestOnly || tool.requiresApproval)) return { ...decision, action: "run", reason: tool.requiresApproval ? "covered by the tool's own exact-argument approval" : "only records a request for the owner" };
  if (decision.action === "ask") {
    // an approval for these exact arguments, made earlier, lets the call run once
    if (approvalId) {
      requireApproval(approvalId, `tool.${tool.name}`, actor, args ?? {});
      return { ...decision, action: "run", reason: `approved by the owner (${approvalId})` };
    }
    const approval = requestApproval({
      action: `tool.${tool.name}`,
      actor,
      payload: args ?? {},
      ttlMs: Number(process.env.OMNI_APPROVAL_TTL_MS) || 24 * 60 * 60 * 1000,
    });
    append("tool.paused", actor, { tool: tool.name, approvalId: approval.id, reason: decision.reason, floor: decision.floor ?? null, grantKey: decision.grantKey ?? null, argsHash });
    throw Object.assign(new Error(`waiting for the owner's approval: ${decision.reason}`), {
      code: "tool/approval-required", tool: tool.name, approvalId: approval.id, decision,
    });
  }
  return decision;
}

export { grantKey };
