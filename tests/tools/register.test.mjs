// register.test.mjs — the library, knowledge and tools modules as gated core tools.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.OMNI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "omni-register-test-"));

const { callTool, listTools } = await import("../../core/kernel.mjs");
await import("../../core/tools.mjs");
const { kvSet } = await import("../../core/store.mjs");
const { registerAgent } = await import("../../core/agents.mjs");
const { registerOmniTools, fromJSONSchema } = await import("../../tools/register.mjs");
const { validate } = await import("../../core/schema.mjs");
const { startKiwix } = await import("../library/helpers/kiwix_fixture.mjs");
const { startFakeEmbedServer } = await import("../knowledge/helpers/fakes.mjs");

registerOmniTools();
registerOmniTools(); // twice is harmless
const op = { actor: "operator" };

test("every tool is registered with the effect the gate decides from", () => {
  const effects = Object.fromEntries(listTools().map((x) => [x.name, x.effect]));
  assert.deepEqual(
    { library_search: effects.library_search, library_page: effects.library_page, place_lookup: effects.place_lookup, query_knowledge: effects.query_knowledge, knowledge_ingest: effects.knowledge_ingest, web_search: effects.web_search, browse_url: effects.browse_url, run_shell: effects.run_shell, run_python: effects.run_python, render_video: effects.render_video },
    { library_search: "read", library_page: "read", place_lookup: "read", query_knowledge: "read", knowledge_ingest: "write", web_search: "external", browse_url: "external", run_shell: "write", run_python: "write", render_video: "write" },
  );
});

test("JSON Schema converts to the core's schema and validates the same way", () => {
  const s = fromJSONSchema({ type: "object", required: ["q"], additionalProperties: false, properties: { q: { type: "string", minLength: 1, maxLength: 5 }, n: { type: "integer", minimum: 1, maximum: 3 }, mode: { type: "string", enum: ["a", "b"] }, list: { type: "array", maxItems: 2, items: { type: "string" } } } });
  assert.deepEqual(validate(s, { q: "hi", n: 2, mode: "a", list: ["x"] }), { q: "hi", n: 2, mode: "a", list: ["x"] });
  for (const bad of [{}, { q: "" }, { q: "toolong" }, { q: "x", n: 9 }, { q: "x", mode: "c" }, { q: "x", list: ["a", "b", "c"] }, { q: "x", extra: 1 }])
    assert.throws(() => validate(s, bad), undefined, JSON.stringify(bad));
});

test("unconfigured services answer 'unavailable' and name the setting", async () => {
  kvSet("omni.settings", {});
  const r = await callTool("library_search", { query: "water" }, op);
  assert.equal(r.result.status, "unavailable");
  assert.match(r.result.message, /kiwix\.baseUrl/);
  assert.equal((await callTool("knowledge_ingest", { title: "t", text: "x" }, op)).result.status, "unavailable");
  const q = await callTool("query_knowledge", { query: "how do I purify water" }, op);
  assert.equal(q.result.status, "no_results");
});

test("library search and page read through the gate, from a kiwix server", async () => {
  const kiwix = await startKiwix();
  try {
    kvSet("omni.settings", { kiwix: { baseUrl: kiwix.url } });
    const found = await callTool("library_search", { query: "water purification" }, op);
    assert.equal(found.result.status, "ok");
    const hit = found.result.results.find((h) => /Water purification/.test(h.title));
    assert.ok(hit, "the article is found");
    const page = await callTool("library_page", { book: hit.book, path: hit.path }, op);
    assert.match(page.result.text, /Boiling water for one minute/);
  } finally { await kiwix.close(); }
});

test("knowledge: ingest, retrieve, and fall back to the library with a citation when nothing matches", async () => {
  const kiwix = await startKiwix();
  const embed = await startFakeEmbedServer({ dims: 64 });
  try {
    kvSet("omni.settings", { kiwix: { baseUrl: kiwix.url }, knowledge: { embedder: { kind: "ollama", baseUrl: embed.url, model: "fake-embed" }, retrieval: { scoreThreshold: 0.2, minFinalScore: 0.2 } } });
    // (the fake embedder is a bag of words, so its cosines are lower than a real model's)
    const added = await callTool("knowledge_ingest", { title: "Greenhouse notes", text: "The solar greenhouse vents open at 27 degrees. Seedlings sit on the south bench. Water the seedlings at dawn." }, op);
    assert.equal(added.result.status, "added");
    const again = await callTool("knowledge_ingest", { title: "Greenhouse notes", text: "The solar greenhouse vents open at 27 degrees. Seedlings sit on the south bench. Water the seedlings at dawn." }, op);
    assert.equal(again.result.status, "unchanged", "ingest is idempotent");
    const hit = await callTool("query_knowledge", { query: "solar greenhouse vents open at 27 degrees" }, op);
    assert.equal(hit.result.status, "ok");
    assert.match(JSON.stringify(hit.result.results), /27 degrees/);
    const fallback = await callTool("query_knowledge", { query: "How do I purify river water? Is water purification hard?" }, op);
    assert.equal(fallback.result.source, "fallback");
    assert.equal(fallback.result.results[0].metadata.origin, "library");
    assert.match(fallback.result.results[0].metadata.source, /^\/content\//);
  } finally { await kiwix.close(); await embed.close(); }
});

test("an agent's call to these tools passes the gate: reads run, external and write calls wait", async () => {
  registerAgent({ id: "researcher", role: "test", mode: "ask", defaultTools: ["library_search", "web_search", "run_shell"] });
  kvSet("omni.settings", {});
  const read = await callTool("library_search", { query: "water" }, { actor: "researcher" });
  assert.equal(read.result.status, "unavailable", "a read runs (and reports what is missing)");
  for (const [name, args] of [["web_search", { query: "x" }], ["run_shell", { command: "ls" }]])
    await assert.rejects(callTool(name, args, { actor: "researcher" }), (e) => e.code === "tool/approval-required", name);
  await assert.rejects(callTool("run_shell", { command: "rm -rf /" }, { actor: "researcher" }), (e) => e.code === "tool/refused");
});

test("a changed embedding model is refused until the owner resets or confirms, on the live store", async () => {
  const { knowledgeEmbedderAction } = await import("../../tools/register.mjs");
  const a = await startFakeEmbedServer({ dims: 64, seed: "A" });
  const b = await startFakeEmbedServer({ dims: 64, seed: "B" });
  const base = { retrieval: { scoreThreshold: 0.2, minFinalScore: 0.2 } };
  try {
    kvSet("omni.settings", { knowledge: { embedder: { kind: "ollama", baseUrl: a.url, model: "embed-a" }, ...base } });
    assert.equal((await callTool("knowledge_ingest", { title: "t", text: "the river ferry leaves at nine" }, op)).result.ok, true);
    kvSet("omni.settings", { knowledge: { embedder: { kind: "ollama", baseUrl: b.url, model: "embed-b" }, ...base } });
    assert.equal((await callTool("query_knowledge", { query: "ferry" }, op)).result.status, "embedder_changed");
    const reset = await knowledgeEmbedderAction("reset");
    assert.equal(reset.ok, true);
    assert.equal(reset.restartNeeded, false);
    assert.equal((await callTool("knowledge_ingest", { title: "t2", text: "the mountain bus leaves at ten" }, op)).result.ok, true, "works at once, no restart");
  } finally { await a.close(); await b.close(); }
});

test("documents with credentials, and credential files, never enter the shared knowledge base", async () => {
  const embed = await startFakeEmbedServer({ dims: 64 });
  try {
    kvSet("omni.settings", { knowledge: { embedder: { kind: "ollama", baseUrl: embed.url, model: "fake" } } });
    const r = await callTool("knowledge_ingest", { title: "keys", text: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----" }, op);
    assert.equal(r.result.status, "refused");
    const { home } = await import("../../core/store.mjs");
    const own = await callTool("knowledge_ingest", { path: path.join(home, "identity.json") }, op);
    assert.equal(own.result.status, "refused", "even the owner cannot add the node's key file");
  } finally { await embed.close(); }
});
