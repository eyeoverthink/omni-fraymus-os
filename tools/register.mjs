// Registers the library, knowledge and tools modules as core tools, so that
// every call by anyone goes through core/kernel.mjs callTool and its gate.
//
// Clients are built from the owner's settings (kvGet("omni.settings")) when a
// tool is called, so changing a setting takes effect without a restart. A
// tool whose service is not configured answers with status "unavailable" and
// says which setting is missing; it does not throw.

import path from "node:path";
import fs from "node:fs";
import { defineOSTool, getTool } from "../core/kernel.mjs";
import { t } from "../core/schema.mjs";
import { kvGet, home } from "../core/store.mjs";
import { TOOLS, mcpToolContract } from "./index.mjs";
import { assertNoSecrets } from "../core/util.mjs";
import { classifyPath } from "../control/paths.mjs";
import { policyContext } from "../core/gate.mjs";
import { createMcpClient, parseMcpConfig } from "./mcp_client.mjs";
import { createKiwixClient, createPlaceLookup } from "../library/index.mjs";
import { createEmbedder, openStore, createRetriever, createIngestor, takeFingerprint } from "../knowledge/index.mjs";

export const settings = () => kvGet("omni.settings", {}) ?? {};

/** Convert the JSON Schema subset the tools use into the core's schema language. */
export function fromJSONSchema(js) {
  if (!js || typeof js !== "object") return t.any();
  if (Array.isArray(js.enum)) return t.enum(js.enum);
  switch (js.type) {
    case "string": return t.string({ ...(js.minLength !== undefined ? { min: js.minLength } : {}), ...(js.maxLength !== undefined ? { max: js.maxLength } : {}), ...(js.pattern ? { pattern: js.pattern } : {}) });
    case "integer": return t.integer({ ...(js.minimum !== undefined ? { min: js.minimum } : {}), ...(js.maximum !== undefined ? { max: js.maximum } : {}) });
    case "number": return t.number({ ...(js.minimum !== undefined ? { min: js.minimum } : {}), ...(js.maximum !== undefined ? { max: js.maximum } : {}) });
    case "boolean": return t.boolean();
    case "array": return t.array(fromJSONSchema(js.items), { ...(js.minItems !== undefined ? { min: js.minItems } : {}), ...(js.maxItems !== undefined ? { max: js.maxItems } : {}) });
    case "object": {
      if (!js.properties) return js.additionalProperties === false ? t.object({}) : t.record(t.any());
      const required = new Set(js.required ?? []);
      const shape = {};
      for (const [key, value] of Object.entries(js.properties)) shape[key] = required.has(key) ? fromJSONSchema(value) : t.optional(fromJSONSchema(value));
      return t.object(shape, { strict: js.additionalProperties === false });
    }
    default: return t.any();
  }
}

// The system's own secrets, read from the home folder each time (they are few
// and small): the owner key, the node's private key, the agents' private keys.
// A document that contains any of them, in any of the forms they are stored
// in, is refused, whatever else the generic secret check thinks of it.
function containsSystemSecret(content) {
  const haystack = String(content ?? "");
  const compact = haystack.replace(/\s+/g, "");
  const secrets = [];
  try { secrets.push(["the owner key", fs.readFileSync(path.join(home, "owner.key"), "utf8").trim()]); } catch {}
  try {
    const id = JSON.parse(fs.readFileSync(path.join(home, "identity.json"), "utf8"));
    secrets.push(["the node's private key", String(id.privateKeyPem ?? "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")]);
  } catch {}
  try {
    for (const name of fs.readdirSync(path.join(home, "keys"))) {
      const k = JSON.parse(fs.readFileSync(path.join(home, "keys", name), "utf8"));
      for (const v of Object.entries(k).filter(([key]) => /private|secret/i.test(key)).map(([, v]) => v))
        secrets.push(["an agent's private key", String(v).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")]);
    }
  } catch {}
  for (const [what, value] of secrets) {
    if (!value || value.length < 16) continue;
    // the whole value, or any long piece of it (a key split across lines or quoted in part)
    if (compact.includes(value) || compact.toLowerCase().includes(value.toLowerCase())) return what;
    for (let i = 0; i + 32 <= value.length; i += 16) if (compact.includes(value.slice(i, i + 32))) return what;
  }
  return null;
}

const unavailable = (what, setting) => ({ ok: false, status: "unavailable", message: `${what} is not configured (settings: ${setting})` });

// ---- service clients, cached per configuration ------------------------------

let kiwixCache = null;
function kiwix() {
  const url = settings().kiwix?.baseUrl;
  if (!url) return null;
  if (kiwixCache?.url !== url) kiwixCache = { url, client: createKiwixClient(url) };
  return kiwixCache.client;
}

let placesCache = null;
function places() {
  const dir = settings().maps?.dir;
  if (!dir) return null;
  const lib = kiwix();
  if (placesCache?.dir !== dir || placesCache?.lib !== lib) {
    placesCache?.lookup.close?.().catch?.(() => {});
    placesCache = { dir, lib, lookup: createPlaceLookup({ mapsDir: dir, library: lib }) };
  }
  return placesCache.lookup;
}

// Fraymus' relevance floors are tuned for nomic-embed-text; another embedding
// model may need its own. Only these three numbers may be changed.
function retrievalTuning(r = {}) {
  const out = {};
  for (const key of ["scoreThreshold", "minFinalScore", "topK"]) if (Number.isFinite(r?.[key])) out[key] = r[key];
  return out;
}

let knowledgeCache = null;
function knowledge() {
  const cfg = settings().knowledge?.embedder;
  if (!cfg?.baseUrl) return null;
  const key = JSON.stringify([cfg, settings().knowledge?.retrieval ?? null]);
  if (knowledgeCache?.key !== key) {
    knowledgeCache?.store?.close?.();
    const dir = path.join(home, "knowledge");
    fs.mkdirSync(dir, { recursive: true });
    const store = openStore({ path: path.join(dir, "knowledge.sqlite") });
    const embedder = createEmbedder(cfg);
    // when nothing in the knowledge base survives, look in the offline library
    // and the maps, and cite what was found (Fraymus' fallback, kept with tools on)
    const fallback = async ({ question }) => {
      const chunks = [];
      const place = await places()?.ground(question).catch(() => null);
      if (place) chunks.push(place);
      const page = await kiwix()?.ground(question).catch(() => null);
      if (page) chunks.push(page);
      return chunks;
    };
    knowledgeCache = { key, store, embedder, retriever: createRetriever({ store, embedder, fallback, ...retrievalTuning(settings().knowledge?.retrieval) }), ingestor: createIngestor({ store, embedder }), bound: null };
  }
  return knowledgeCache;
}

// The store only works with the embedder it was built with. Bind it once per
// configuration: a first store records it; a store built with a different
// embedder answers "embedder_changed" until the owner confirms or re-indexes.
async function boundKnowledge() {
  const k = knowledge();
  if (!k) return null;
  k.bound ??= takeFingerprint(k.embedder).then((fp) => k.store.bindEmbedder(fp)).catch((error) => { k.bound = null; throw error; });
  const binding = await k.bound;
  if (binding?.status === "different") return { ...k, mismatch: binding };
  return k;
}

/**
 * The owner's answer to "the embedding model changed": confirm the new model
 * for the existing vectors, or reset the store so documents are added again.
 * Acts on the live store, so the knowledge tools see the change at once.
 */
export async function knowledgeEmbedderAction(action) {
  const k = knowledge();
  if (!k) return { ok: false, status: "unavailable", message: "the knowledge base is not configured (settings: knowledge.embedder)" };
  if (!["confirm", "reset"].includes(action)) throw new Error('action must be "confirm" or "reset"');
  await (k.bound ??= takeFingerprint(k.embedder).then((fp) => k.store.bindEmbedder(fp)));
  const result = action === "confirm" ? k.store.confirmEmbedder() : k.store.resetForEmbedder();
  k.bound = null; // bind again on the next use, against the new state
  return { ok: true, action, result: result ?? null, restartNeeded: false };
}

const embedderChanged = (binding) => ({ ok: false, status: "embedder_changed", message: `the knowledge base was built with a different embedding model (${binding.reason}). Re-index it, or confirm the new model in settings.` });

const toolContext = (signal) => {
  const s = settings();
  return {
    signal,
    searxngUrl: s.searxng?.baseUrl,
    mediaDir: s.media?.dir,
    sandbox: { ...(s.sandbox ?? {}), ...(s.sandbox?.networks ? { allowedNetworks: s.sandbox.networks } : {}) },
  };
};

// ---- the tools ----------------------------------------------------------------

function define(tool) {
  if (getTool(tool.name)) return; // registering twice is harmless
  defineOSTool(tool);
}

export function registerOmniTools() {
  define({
    name: "library_search",
    description: "Search the offline library (Kiwix: Wikipedia and other books). Returns titles, book and path for library_page.",
    effect: "read",
    inputSchema: t.object({ query: t.string({ min: 1, max: 500 }), limit: t.optional(t.integer({ min: 1, max: 20 })) }),
    execute: async ({ query, limit }) => {
      const k = kiwix();
      if (!k) return unavailable("the offline library", "kiwix.baseUrl");
      return { ok: true, status: "ok", results: await k.search(query, { limit: limit ?? 5 }) };
    },
  });
  define({
    name: "library_page",
    description: "Read one page of the offline library as text.",
    effect: "read",
    inputSchema: t.object({ book: t.string({ min: 1, max: 300 }), path: t.string({ min: 1, max: 1000 }) }),
    execute: async ({ book, path: p }) => {
      const k = kiwix();
      if (!k) return unavailable("the offline library", "kiwix.baseUrl");
      const page = await k.fetchPage(book, p);
      return { ok: true, status: "ok", book: page.book, path: page.path, title: page.title, text: page.text.slice(0, 20_000), truncated: page.text.length > 20_000 };
    },
  });
  define({
    name: "place_lookup",
    description: "Answer 'where is X' or 'how far is X from Y' from the offline maps and encyclopedia, with distance and direction.",
    effect: "read",
    inputSchema: t.object({ question: t.string({ min: 1, max: 500 }) }),
    execute: async ({ question }) => {
      const p = places();
      if (!p) return unavailable("offline maps", "maps.dir");
      const chunk = await p.ground(question);
      return chunk ? { ok: true, status: "ok", ...chunk } : { ok: true, status: "not_found", message: "no matching place in the offline maps" };
    },
  });
  define({
    name: "query_knowledge",
    description: "Search the knowledge base (documents the owner added). Falls back to the offline library and maps when nothing matches, and cites the page.",
    effect: "read",
    inputSchema: t.object({ query: t.string({ min: 1, max: 2000 }), limit: t.optional(t.integer({ min: 1, max: 20 })) }),
    execute: async ({ query, limit }) => {
      const k = await boundKnowledge();
      if (k?.mismatch) return embedderChanged(k.mismatch);
      if (!k) {
        // no knowledge base configured: the library and maps still answer
        const chunks = [];
        const place = await places()?.ground(query).catch(() => null);
        if (place) chunks.push(place);
        const page = await kiwix()?.ground(query).catch(() => null);
        if (page) chunks.push(page);
        return { ok: true, status: chunks.length ? "ok" : "no_results", source: "library", results: chunks };
      }
      const { results, source, trace } = await k.retriever.retrieve(query, { topK: limit });
      return { ok: true, status: results.length ? "ok" : "no_results", source, results, trace: { skipped: trace.skipped, timedOut: trace.timedOut, error: trace.error } };
    },
  });
  define({
    name: "knowledge_ingest",
    description: "Add a document to the knowledge base (text, Markdown or HTML).",
    effect: "write",
    pathsAre: "read",
    // either text with a title, or a file path (.txt, .md, .html); a path is
    // judged by the gate's path rules like any other file argument
    inputSchema: t.object({ title: t.optional(t.string({ min: 1, max: 300 })), text: t.optional(t.string({ min: 1, max: 2_000_000 })), path: t.optional(t.string({ min: 1, max: 1000 })), format: t.optional(t.enum(["text", "markdown", "html"])), source: t.optional(t.string({ max: 1000 })) }),
    execute: async ({ title, text, path: file, format, source }, ctx = {}) => {
      if (Boolean(text) === Boolean(file)) return { ok: false, status: "invalid", message: "give either text (with a title) or a path, not both" };
      // the knowledge base is shared by every agent: nothing secret goes in
      let resolvedFile = null;
      let content = text;
      if (file) {
        // the gate judged the path as written; judge the real path again here,
        // after links and junctions are resolved, with the same workspace the
        // gate used for this caller
        const { workspace } = policyContext(ctx.actor ?? "operator");
        let real;
        try { real = fs.realpathSync.native(path.resolve(workspace, file)); } catch { return { ok: false, status: "invalid", message: `no such file: ${file}` }; }
        const verdict = classifyPath(real, workspace, { home });
        if (verdict.decision === "refuse") return { ok: false, status: "refused", message: verdict.reason };
        if (!/\.(txt|md|markdown|html?|text)$/i.test(real)) return { ok: false, status: "invalid", message: "only .txt, .md and .html files can be added" };
        // a hard link is the same file under a second name, and resolves to
        // itself, so the real-path check cannot see where it really points
        const stat = fs.statSync(real);
        if (stat.nlink > 1) return { ok: false, status: "refused", message: `${file} has more than one name on disk (a hard link); copy it to make a plain file` };
        resolvedFile = real;
        content = fs.readFileSync(real, "utf8");
      }
      try { assertNoSecrets(content, "a knowledge document"); }
      catch (error) { return { ok: false, status: "refused", message: `${error.message}; the knowledge base is shared by every agent, so secrets are never added` }; }
      const own = containsSystemSecret(content);
      if (own) return { ok: false, status: "refused", message: `the document contains ${own}; the knowledge base is shared by every agent` };
      if (text && !title) return { ok: false, status: "invalid", message: "text needs a title" };
      const k = await boundKnowledge();
      if (!k) return unavailable("the knowledge base", "knowledge.embedder");
      if (k.mismatch) return embedderChanged(k.mismatch);
      if (resolvedFile) return { ok: true, ...(await k.ingestor.ingestFile(resolvedFile, { title, format })) };
      return { ok: true, ...(await k.ingestor.ingestText({ title, text, format: format ?? "text", source })) };
    },
  });

  // the tools module: web, browse, sandbox, video
  for (const tool of Object.values(TOOLS)) {
    define({
      name: tool.name,
      description: tool.description,
      // a read that sends data off this machine is "external" to the gate
      effect: tool.leavesMachine ? "external" : tool.effect,
      inputSchema: fromJSONSchema(tool.inputSchema),
      execute: (args) => tool.run(args, toolContext()),
    });
  }
}

/** Discover the configured MCP servers and register their allowed tools. */
export async function registerMcpTools() {
  const servers = settings().mcpServers;
  if (!Array.isArray(servers) || !servers.length) return [];
  // settings keep a list; the client takes { servers: { name: {...} } }
  const { config, problems } = parseMcpConfig({ servers: Object.fromEntries(servers.map(({ name, ...rest }) => [name, rest])) });
  for (const problem of problems) console.warn(`[mcp] ${problem}`);
  const client = createMcpClient(config);
  const discovered = await client.discover();
  const added = [];
  for (const tool of discovered.tools ?? []) {
    const contract = mcpToolContract(tool);
    const name = contract.name.toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(name) || getTool(name)) continue;
    define({
      name,
      description: contract.description,
      effect: contract.effect,
      inputSchema: fromJSONSchema(contract.inputSchema ?? { type: "object" }),
      execute: (args) => contract.run(args, { mcp: client }),
    });
    added.push(name);
  }
  return added;
}
