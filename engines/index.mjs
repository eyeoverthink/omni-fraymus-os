import { ollamaEngine } from "./ollama.mjs";
import { openaiEngine } from "./openai.mjs";
import { anthropicEngine } from "./anthropic.mjs";
import { scriptedEngine } from "./scripted.mjs";

export { ollamaEngine, openaiEngine, anthropicEngine, scriptedEngine };
export { classifyError, ndjson, sse, parseArgs } from "./engine.mjs";

/** Build an engine from a stored account: { kind, baseUrl, apiKey, model, ... }. */
export function createEngine(account) {
  switch (account?.kind) {
    case "ollama": return ollamaEngine(account);
    case "openai": return openaiEngine(account);
    case "anthropic": return anthropicEngine(account);
    default: throw new Error(`unknown engine kind ${account?.kind}`);
  }
}
