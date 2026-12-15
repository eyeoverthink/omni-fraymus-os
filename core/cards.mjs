import { getAgent, registerAgent } from "./agents.mjs";
import { getArtifact, registerArtifact, verifyArtifact } from "./registry.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, sha256 } from "./util.mjs";

const CARD_SCHEMA = "agentic-os.agent-card/1";
const PORTABLE_KEYS = [
  "id",
  "role",
  "description",
  "mission",
  "capabilities",
  "lane",
  "defaultTools",
  "model",
  "channels",
  "skills",
  "subagents",
];

function validId(id) {
  return /^[A-Za-z0-9_.:-]{1,100}$/.test(id || "");
}

export function exportAgentCard(id, { version = "1.0.0" } = {}) {
  const agent = getAgent(id);
  if (!agent) throw Error(`Unknown agent ${id}`);
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(version)) throw Error("Invalid card version");
  const card = { schema: CARD_SCHEMA, version };
  for (const key of PORTABLE_KEYS) {
    if (agent[key] !== undefined) card[key] = agent[key];
  }
  card.runtime = {
    compatibleWith: "agentic-os-v1",
    capabilityModel: "defaultTools+approvalGates",
    privacyModel: "public/private/sealed",
  };
  assertNoSecrets(card, "Agent card");
  return { card, hash: sha256(canonical(card)) };
}

function validateCard(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) throw Error("Agent card object required");
  if (card.schema !== CARD_SCHEMA) throw Error("Invalid agent card schema");
  if (!validId(card.id)) throw Error("Invalid agent card id");
  if (!validId(card.version)) throw Error("Invalid agent card version");
  if (typeof card.role !== "string" || !card.role.trim()) throw Error("Agent card role required");
  if (card.capabilities !== undefined && !Array.isArray(card.capabilities)) throw Error("capabilities must be an array");
  if (card.defaultTools !== undefined && !Array.isArray(card.defaultTools)) throw Error("defaultTools must be an array");
  if (Buffer.byteLength(canonical(card)) > 64 * 1024) throw Error("Agent card too large");
  assertNoSecrets(card, "Agent card");
  return card;
}

export function importAgentCard(card, { actor = "operator" } = {}) {
  card = validateCard(card);
  const agentBody = { ...card };
  delete agentBody.schema;
  delete agentBody.version;
  delete agentBody.runtime;
  const agent = registerAgent({ ...agentBody, status: "imported-agent-card" });
  const manifest = { schema: "agentic-os.agent-card-artifact/1", card };
  const expectedHash = sha256(canonical({ kind: "agent-card", name: card.id, version: card.version, manifest }));
  let artifact = getArtifact(card.id, card.version);
  if (!artifact) {
    artifact = registerArtifact({ kind: "agent-card", name: card.id, version: card.version, manifest, actor });
  } else if (artifact.hash !== expectedHash) {
    throw Error(`Conflicting agent-card artifact already registered for ${card.id}@${card.version}`);
  }
  append("agent-card.import", actor, { id: card.id, version: card.version, artifact: artifact.id, hash: sha256(canonical(card)) });
  return { agent, artifact, verification: verifyArtifact(card.id, card.version) };
}
