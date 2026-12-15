import { all, get, run } from "./store.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, now } from "./util.mjs";
import { loadAgentPresets } from "./presets.mjs";
import { ensureAgentKey } from "./identity.mjs";

function validateAgent(agent) {
  if (!agent || typeof agent !== "object") throw Error("Agent object required");
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(agent.id || "")) throw Error("Invalid agent id");
  if (typeof agent.role !== "string" || !agent.role.trim()) throw Error("Agent role required");
  if (Buffer.byteLength(canonical(agent)) > 24 * 1024) throw Error("Agent manifest too large");
  assertNoSecrets(agent, "Agent manifest");
  // identity is cryptographic, not nominal: every registered agent IS a
  // keypair (fraymus v13, ported). the fx number and public key go into the
  // manifest — public material only, the private key never leaves keys/.
  // caller-supplied fx/publicKey fields are ignored: identity is derived
  // from the held key, not claimed by the manifest.
  const keyIdentity = ensureAgentKey(agent.id);
  const { fx, publicKeyHex } = keyIdentity;
  const keyCreated = keyIdentity.created;
  return {
    schema: "agentic-os.agent/1",
    capabilities: [],
    status: "registered",
    ...agent,
    fx,
    publicKeyHex,
    keyCreated,
    identityScheme: "fraymus-v13/agentic-os-port-1",
  };
}

export function registerAgent(agent) {
  const body = validateAgent(agent);
  const ts = now();
  const prior = get("SELECT created FROM agents WHERE id=?", body.id);
  run(
    "INSERT OR REPLACE INTO agents VALUES(?,?,?,?)",
    body.id,
    canonical(body),
    prior?.created || ts,
    ts,
  );
  append(prior ? "agent.update" : "agent.register", body.id, {
    id: body.id,
    role: body.role,
    status: body.status,
    capabilities: body.capabilities,
  });
  return { ...body, created: prior?.created || ts, updated: ts };
}

export function getAgent(id) {
  const row = get("SELECT * FROM agents WHERE id=?", id);
  if (!row) return null;
  return { ...JSON.parse(row.body), created: row.created, updated: row.updated };
}

export function listAgents({ limit = 100 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  return all("SELECT * FROM agents ORDER BY id LIMIT ?", limit).map((row) => ({
    ...JSON.parse(row.body),
    created: row.created,
    updated: row.updated,
  }));
}

export function seedAgents() {
  for (const agent of [
    {
      id: "kernel",
      role: "operating-layer kernel",
      description: "Owns typed tools, durable process state, memory, registry, ledger verification, and local observability.",
      capabilities: ["typed-tools", "scheduler", "ledger", "memory", "registry", "composer", "transmuter"],
      status: "resident",
    },
    {
      id: "baremetal-guide",
      role: "service and technical-support agent",
      description: "Evidence-first field-service chief engineer supporting the machine from bare-metal construction through completion.",
      capabilities: ["support", "diagnosis", "reverse-engineering-boundary", "completion-planning"],
      defaultTools: ["os_boot", "os_status", "agent_list", "process_submit", "process_list", "process_wait", "memory_write", "memory_search", "artifact_list", "artifact_verify", "component_list", "workflow_list", "ledger_verify", "ledger_list", "privacy_classify", "approval_request", "approval_list"],
      status: "external-agent-sdk",
    },
  ]) {
    const existing = getAgent(agent.id);
    if (!existing) registerAgent(agent);
    else if (agent.defaultTools && !Array.isArray(existing.defaultTools)) registerAgent({ ...existing, ...agent });
  }
  for (const preset of loadAgentPresets()) {
    if (!getAgent(preset.id)) registerAgent(preset);
  }
  return listAgents();
}
