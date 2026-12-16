// The owner's answer when the knowledge base was built with another embedding
// model: keep the vectors and accept the new model ("confirm"), or empty the
// store and record the new model so documents can be ingested again ("reset").
//
// This opens the knowledge store file (<home>/knowledge/knowledge.sqlite, the
// one tools/register.mjs uses), binds the configured embedder by its
// fingerprint, and calls the store's confirmEmbedder() or resetForEmbedder().
//
// tools/register.mjs keeps its own open store and caches its binding, and does
// not export either. Until it exports an action of its own (main.mjs prefers
// `knowledgeEmbedderAction` from tools/register.mjs when it exists), the
// running knowledge tools keep the comparison they made at their first call:
// they see the change after the server restarts or the knowledge settings
// change. The result says so (`restartNeeded`).

import fs from "node:fs";
import path from "node:path";
import { kvGet, home as coreHome } from "../core/store.mjs";
import { openStore, createEmbedder as realCreateEmbedder, takeFingerprint } from "../knowledge/index.mjs";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * @param {object} [o]
 * @param {string} [o.home]
 * @param {() => object} [o.settings]           the owner's settings
 * @param {(config: object) => object} [o.createEmbedder]
 * @returns {(action: "confirm"|"reset") => Promise<object>}
 */
export function createKnowledgeEmbedderAction({ home = coreHome, settings = () => kvGet("omni.settings", {}) ?? {}, createEmbedder = realCreateEmbedder } = {}) {
  return async function knowledgeEmbedder(action) {
    if (!["confirm", "reset"].includes(action)) throw fail(400, "http/invalid-input", 'action must be "confirm" or "reset"');
    const config = settings()?.knowledge?.embedder;
    if (!config?.baseUrl) throw fail(503, "knowledge/unavailable", "the knowledge base is not configured (settings: knowledge.embedder)");
    let fingerprint;
    try { fingerprint = await takeFingerprint(createEmbedder(config)); }
    catch (error) { throw fail(503, "knowledge/embedder-unreachable", `the embedder did not answer: ${String(error?.message ?? error).slice(0, 300)}`); }
    const dir = path.join(home, "knowledge");
    fs.mkdirSync(dir, { recursive: true });
    const store = openStore({ path: path.join(dir, "knowledge.sqlite") });
    try {
      const before = store.bindEmbedder(fingerprint);
      let after;
      try { after = action === "confirm" ? store.confirmEmbedder() : store.resetForEmbedder(); }
      catch (error) { throw fail(400, "knowledge/embedder-refused", String(error?.message ?? error)); }
      return { action, model: fingerprint.model, dims: fingerprint.dims, before, after, restartNeeded: true };
    } finally {
      store.close();
    }
  };
}
