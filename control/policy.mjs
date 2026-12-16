// The approval policy: given a tool call, decide whether it runs, asks the
// owner, or is refused.
//
// Inputs are the call (tool name, its declared effect and floor, its
// arguments), the agent's mode, the agent's cert level, and the grants the
// owner has made. Text written by a model is never an input: the decision
// depends only on what the call would do.
//
// Order:
//   1. Hardline refusals (control/shell.mjs): refused whatever else is true.
//   2. Floors (spending, publishing, deleting outside the workspace, writing
//      secrets): always ask. No mode and no grant covers a floor.
//   3. The mode: plan allows reads only; ask asks for everything that is not
//      a pure read; smart asks for what the classifier calls risky; auto runs
//      everything that is not a floor.
//   4. Grants: an "always allow" for an exact key turns a smart-mode ask into
//      a run. Grants never apply in ask or plan mode.
//
// The mode an agent may use is capped by its cert level (earned from verdicts
// in the record): level 0 may use plan or ask; level 1 adds smart; level 2 adds
// auto. A requested mode above the cap is lowered, and the result says so.

import { classifyShell, tokenize } from "./shell.mjs";
import { classifyPath } from "./paths.mjs";

export const MODES = ["plan", "ask", "smart", "auto"];
export const EFFECTS = ["read", "write", "model", "external", "idempotent"];
export const FLOORS = ["spend", "publish", "delete", "secrets", "send"];

const MODE_CAP = [["plan", "ask"], ["plan", "ask", "smart"], ["plan", "ask", "smart", "auto"]];

/** The highest mode an agent at `certLevel` may use. */
export function allowedModes(certLevel = 0) {
  const level = Math.max(0, Math.min(MODE_CAP.length - 1, Number(certLevel) || 0));
  return MODE_CAP[level];
}

/** Lower `requested` to what `certLevel` allows. */
export function effectiveMode(requested, certLevel = 0) {
  const allowed = allowedModes(certLevel);
  if (!MODES.includes(requested)) return { mode: "ask", lowered: true, reason: `unknown mode ${requested}` };
  if (allowed.includes(requested)) return { mode: requested, lowered: false };
  return { mode: allowed.at(-1), lowered: true, reason: `cert level ${certLevel} allows at most ${allowed.at(-1)}` };
}

/**
 * The key an "always allow" grant is stored under. Only exact keys: a tool
 * name; for shell, the exact command (its words, single-spaced, so spacing
 * does not matter but every flag and argument does); for fetches, the host.
 * A compound, redirected or substituted command gets no key, and neither do
 * shells, interpreters and deletes, so none of them can be granted at all.
 */
export function grantKey(call) {
  if (call.tool === "run_shell") {
    const command = String(call.args?.command ?? "");
    if (/[\r\n;&|<>$`(){}\\]/.test(command)) return null;
    // glob, tilde and comment characters mean different things quoted and
    // unquoted, and the key is made after quotes are removed: no key at all
    if (/[*?[\]~#]/.test(command)) return null;
    const { tokens, complex } = tokenize(command);
    if (complex || !tokens.length || tokens.some((t) => t.type !== "word")) return null;
    const words = tokens.map((t) => t.value);
    const prog = words[0].split("/").pop();
    if (["sh", "bash", "zsh", "dash", "fish", "pwsh", "powershell", "cmd", "python", "python3", "node", "perl", "ruby", "php", "rm", "rmdir", "sudo", "su", "doas", "eval", "exec", "xargs", "env", "busybox", "command"].includes(prog)) return null;
    // quoting is kept apart from spacing: each word is JSON-quoted
    return `shell:${words.map((w) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : JSON.stringify(w))).join(" ")}`;
  }
  if (call.args?.url) {
    try { return `host:${new URL(call.args.url).hostname}`; } catch { return null; }
  }
  return `tool:${call.tool}`;
}

/**
 * Decide one call.
 *
 * @param {object} call      { tool, effect, floor?, args }
 *   effect: one of EFFECTS, as the tool declares it.
 *   floor:  optional FLOORS entry the tool declares for every call.
 * @param {object} context   { mode, certLevel, grants: Set<string>, workspace }
 * @returns {{ action: "run"|"ask"|"refuse", reason: string, floor?: string,
 *            grantKey?: string|null, mode: string, modeLowered?: string }}
 */
export function decide(call, context = {}) {
  const { mode, lowered, reason: lowerReason } = effectiveMode(context.mode ?? "ask", context.certLevel ?? 0);
  const out = (action, reason, extra = {}) => ({ action, reason, mode, ...(lowered ? { modeLowered: lowerReason } : {}), ...extra });
  const effect = EFFECTS.includes(call.effect) ? call.effect : "write"; // an undeclared effect is treated as a write

  // 1 and 2: what the call does, independent of the mode.
  let risk = { risky: effect !== "read", reason: `declared effect: ${effect}` };
  let floor = FLOORS.includes(call.floor) ? call.floor : null;
  let floorReason = floor ? `the tool is in the ${floor} class` : null;

  if (call.tool === "run_shell") {
    const v = classifyShell(call.args?.command ?? "");
    if (v.decision === "refuse") return out("refuse", `refused: ${v.reason}`);
    if (v.floor) { floor = v.floor; floorReason = v.reason; }
    risk = { risky: v.decision !== "allow", reason: v.reason };
  }
  for (const [key, value] of Object.entries(call.args ?? {})) {
    if (!/path|file|dir|target|dest|output/i.test(key) || typeof value !== "string") continue;
    // a tool may declare that its path arguments are only read (knowledge_ingest reads a file)
    const p = classifyPath(value, context.workspace, { write: effect !== "read" && call.pathsAre !== "read", remove: call.pathsAre === "deleted", home: context.home });
    if (p.decision === "refuse") return out("refuse", `refused: ${p.reason}`);
    if (p.floor && !floor) { floor = p.floor; floorReason = p.reason; }
    if (p.decision === "ask") risk = { risky: true, reason: p.reason };
  }
  if (effect === "external") risk = { risky: true, reason: "the call reaches outside this machine" };

  if (floor) return out("ask", floorReason, { floor, grantKey: null });

  // 3 and 4: the mode, then grants.
  if (mode === "plan") return effect === "read" && !risk.risky ? out("run", "read-only call in plan mode") : out("refuse", "plan mode allows read-only calls only");
  if (mode === "ask") {
    if (effect === "read" && !risk.risky) return out("run", "read-only call");
    // say why in terms the owner can act on: the mode asks for every such call
    const what = effect === "external" ? "call that reaches outside this machine" : `${effect} call`;
    return out("ask", `ask mode: every ${what} waits for the owner${risk.risky && risk.reason && !risk.reason.startsWith("declared effect") ? ` (${risk.reason})` : ""}`, { grantKey: null });
  }
  if (mode === "auto") return out("run", "auto mode");
  // smart
  if (!risk.risky) return out("run", risk.reason);
  const key = grantKey(call);
  if (key && context.grants?.has?.(key)) return out("run", `granted: ${key}`, { grantKey: key });
  return out("ask", risk.reason, { grantKey: key });
}
