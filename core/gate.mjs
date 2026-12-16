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

import path from "node:path";
import { db, all, get, run, kvGet, home } from "./store.mjs";
import { append } from "./ledger.mjs";
import { now, canonical, sha256 } from "./util.mjs";
import { requestApproval, requireApproval } from "./approvals.mjs";
import { getAgent } from "./agents.mjs";
import { certLadder } from "./agencygate.mjs";
import { decide, grantKey, MODES } from "../control/policy.mjs";
import { getTool } from "./kernel.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS approval_origins(
  id TEXT PRIMARY KEY, origin TEXT NOT NULL, reason TEXT, floor TEXT, created INTEGER NOT NULL
);`);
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
  if (typeof key !== "string" || key.length > 600 || /[\r\n]/.test(key) || !/^(tool:[a-z][a-z0-9_]{1,63}|host:[A-Za-z0-9.-]{1,253}|shell:\S.*)$/.test(key)) throw Error("invalid grant key");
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
  // the workspace: the agent's own, else the one in the owner's settings, else
  // <home>/workspace; never "none", so that relative paths never resolve
  // against wherever the server happened to be started
  const settings = kvGet("omni.settings", {}) ?? {};
  const workspace = agent?.workspace ?? settings.workspace ?? process.env.OMNI_WORKSPACE ?? path.join(home, "workspace");
  return { mode, certLevel, grants, workspace, home };
}

/**
 * Decide and enforce. Returns the decision when the call may run; throws an
 * error with code tool/refused or tool/approval-required otherwise.
 */
export function gate(tool, args, actor, { approvalId } = {}) {
  if (UNGATED.has(actor)) return { action: "run", reason: "the owner or the kernel" };
  const context = policyContext(actor);
  const call = { tool: tool.name, effect: tool.effect, floor: tool.floor, pathsAre: tool.pathsAre, args };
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
    run("INSERT OR REPLACE INTO approval_origins VALUES(?,?,?,?,?)", approval.id, "gate", decision.reason, decision.floor ?? null, now());
    append("tool.paused", actor, { tool: tool.name, approvalId: approval.id, reason: decision.reason, floor: decision.floor ?? null, grantKey: decision.grantKey ?? null, argsHash });
    throw Object.assign(new Error(`waiting for the owner's approval: ${decision.reason}`), {
      code: "tool/approval-required", tool: tool.name, approvalId: approval.id, decision,
    });
  }
  return decision;
}

/**
 * What the owner sees on an approval card. Whoever created the request, the
 * floor and the risk are worked out here, from the call itself, with the same
 * policy the gate uses: an agent cannot make a request look safer than the
 * gate would have judged it.
 */
export function describeApproval(row) {
  const origin = get("SELECT * FROM approval_origins WHERE id=?", row.id);
  const name = /^tool\.([a-z][a-z0-9_]{1,63})$/.exec(row.action ?? "")?.[1];
  const tool = name ? getTool(name) : null;
  let judged = null;
  if (tool) {
    const context = policyContext(row.actor);
    judged = decide({ tool: name, effect: tool.effect, floor: tool.floor, pathsAre: tool.pathsAre, args: row.payload ?? {} }, { ...context, mode: "ask" });
  }
  return {
    origin: origin?.origin ?? "agent",
    originText: origin ? "the gate held this call" : "the agent asked for this approval itself",
    reason: origin?.reason ?? judged?.reason ?? null,
    floor: origin?.floor ?? judged?.floor ?? null,
    refusedByGate: judged?.action === "refuse" ? judged.reason : null,
  };
}

export { grantKey };
