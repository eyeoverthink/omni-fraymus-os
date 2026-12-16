// The system prompt for one job: who the agent is, its mode, the skills it can load, the
// workspace's AGENTS.md, the skills the owner invoked with @name, and the approval rule.

import fs from "node:fs";
import path from "node:path";
import { policyContext } from "../core/gate.mjs";
import { effectiveMode } from "../control/policy.mjs";

export const MAX_AGENTS_MD_BYTES = 32 * 1024;

const MODE_LINES = {
  plan: "plan: you may only read; any call that would change something is refused.",
  ask: "ask: every call that is not a pure read waits for the owner's approval.",
  smart: "smart: routine calls run; risky ones wait for the owner's approval.",
  auto: "auto: calls run without asking, except those the owner must always approve.",
};

/** The workspace's AGENTS.md, whole up to 32 KiB with a note when cut; null when absent or not a regular file. */
export function readAgentsMd(workspace) {
  if (!workspace) return null;
  const file = path.join(workspace, "AGENTS.md");
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null; // a symbolic link or anything else is not read
    const buf = fs.readFileSync(file);
    const cut = buf.length > MAX_AGENTS_MD_BYTES;
    const text = buf.subarray(0, MAX_AGENTS_MD_BYTES).toString("utf8").replace(/�$/, "") + (cut ? "\n[AGENTS.md cut at 32 KiB]" : "");
    return { text, bytes: buf.length, truncated: cut };
  } catch {
    return null;
  }
}

/** The mode this agent actually runs in (its declared mode, lowered to what its cert level allows). */
export function agentMode(agentId) {
  const ctx = policyContext(agentId);
  return effectiveMode(ctx.mode, ctx.certLevel).mode;
}

/**
 * @param {object} o
 * @param {object} o.agent       the agent record (core/agents.mjs)
 * @param {object} [o.skills]    the catalogue from loadSkills
 * @param {string} [o.workspace] folder whose AGENTS.md is included
 * @param {string} [o.invoked]   the text of skills the owner @mentioned (from skills.mentionBlock)
 * @param {string[]} [o.toolNames] the tools offered in this job
 */
export function buildSystemPrompt({ agent, skills, workspace, invoked = "", toolNames = [] }) {
  const parts = [];
  const persona = agent.persona || agent.description || "";
  parts.push(`You are ${agent.id}, ${agent.role}.${persona ? ` ${persona}` : ""}`);
  const mode = agentMode(agent.id);
  parts.push(`Mode: ${MODE_LINES[mode] ?? mode}`);
  parts.push(toolNames.length
    ? `Tools offered in this job: ${toolNames.join(", ")}. A tool call may need the owner's approval: when it does, the call waits for the owner, and if the owner says no you will be told so. Do not retry a refused or denied call with the same arguments; never claim a call ran when it did not.`
    : "No tools are offered in this job: answer from what you know, and say so when you cannot.");

  const agentsMd = readAgentsMd(workspace ?? agent.workspace);
  if (agentsMd) parts.push("## Workspace instructions (AGENTS.md)", agentsMd.text.trim());

  const catalogue = skills?.catalogueText?.() ?? "";
  if (catalogue) {
    parts.push(toolNames.includes("read_skill")
      ? "## Skills (load one with read_skill(name); the owner can also write @name)"
      : "## Skills (the owner can load one by writing @name)",
    catalogue);
  }
  if (invoked) parts.push("## Skills the owner invoked for this message (follow them within your mode and tools)", invoked);
  return parts.join("\n\n").trim();
}
