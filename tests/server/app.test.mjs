import test from "node:test";
import assert from "node:assert/strict";
import { freshHome, fakeRuntime, start, login, client, readEvents } from "./helpers.mjs";

const home = freshHome("app");
process.env.OMNI_HOME = home;

const { createServer } = await import("../../server/app.mjs");
const { createMinimalRuntime } = await import("../../server/minimal-runtime.mjs");
const { callTool, defineOSTool } = await import("../../core/kernel.mjs");
const { t } = await import("../../core/schema.mjs");
const { all, kvGet } = await import("../../core/store.mjs");
const { registerAgent } = await import("../../core/agents.mjs");
const { adjudicateSignatureClaim } = await import("../../core/agencygate.mjs");
const { agentSign } = await import("../../core/identity.mjs");
const { bootKernel } = await import("../../core/boot.mjs");
bootKernel();

defineOSTool({ name: "send_note", description: "Stand-in for a tool in the send floor.", effect: "external", floor: "send", inputSchema: t.object({ to: t.string(), text: t.string() }), execute: async (args) => ({ sent: args }) });
registerAgent({ id: "test-agent", role: "tester", defaultTools: ["memory_write", "send_note", "os_status"] });

const runtime = fakeRuntime();
const settings = { kiwix: { baseUrl: "http://old" } };
const { server, base } = await start(createServer, { runtime, settings, home, heartbeatMs: 40 });
test.after(() => server.shutdown());
const owner = client(base, await login(server, base));

/** An agent's call that waits for the owner; returns the approval id. */
async function pendingCall(name, args, actor = "test-agent") {
  try {
    await callTool(name, args, { actor });
  } catch (error) {
    assert.equal(error.code, "tool/approval-required");
    return error.approvalId;
  }
  throw new Error(`${name} ran without asking`);
}

test("security headers are on every response", async () => {
  const anon = client(base);
  const responses = [
    await anon.get("/health"),
    await anon.get("/api/status"),
    await anon.get("/launch"),
    await anon.get("/"),
    await owner.get("/api/status"),
    await owner.get("/"),
    await owner.get("/app.js"),
    await owner.get("/no-such-file.txt"),
    await owner.get("/api/nope"),
    await owner.post("/api/grants", { key: "bad key", agent: "test-agent" }),
  ];
  for (const res of responses) {
    const csp = res.headers.get("content-security-policy");
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/, "no inline script");
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  }
});

test("request bodies are capped at 1 MB and must be JSON", async () => {
  const big = JSON.stringify({ blob: "x".repeat(1024 * 1024) });
  const tooBig = await owner.put("/api/settings", big);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error.code, "http/body-too-large");
  const notJson = await owner.put("/api/settings", "kiwix=1", { "content-type": "text/plain" });
  assert.equal(notJson.status, 415);
  const broken = await owner.put("/api/settings", "{nope");
  assert.equal(broken.status, 400);
  const list = await owner.put("/api/settings", "[1,2]");
  assert.equal(list.status, 400);
  // a body just under the cap is read
  const under = await owner.post("/api/messages", { agent: "concierge", text: "y".repeat(1000) });
  assert.equal(under.status, 202);
});

test("listening on a non-loopback address is refused", () => {
  const prior = process.env.OMNI_ALLOW_LAN;
  delete process.env.OMNI_ALLOW_LAN;
  try {
    for (const args of [[0, "0.0.0.0"], [0, "::"], [0, "192.168.1.20"], [0], [{ port: 0, host: "10.0.0.5" }]]) {
      const s = createServer({ runtime: fakeRuntime(), home });
      assert.throws(() => s.listen(...args), (error) => error.code === "LISTEN_REFUSED" && /OMNI_ALLOW_LAN=1/.test(error.message), JSON.stringify(args));
      assert.equal(s.listening, false);
    }
  } finally {
    if (prior !== undefined) process.env.OMNI_ALLOW_LAN = prior;
  }
});

test("createServer needs a runtime", () => {
  assert.throws(() => createServer({ home }), /runtime/);
});

test("settings never return secrets", async () => {
  const secret = "sk-test-0123456789abcdef";
  const put = await owner.put("/api/settings", {
    engines: { default: { kind: "openai", baseUrl: "http://127.0.0.1:4000", model: "m", apiKey: secret } },
    mcpServers: [{ name: "hindsight", url: "http://127.0.0.1:8890/mcp", token: "tok-abcdef123456" }],
    kiwix: { baseUrl: "http://127.0.0.1:8090", password: "" },
  });
  assert.equal(put.status, 200);
  assert.ok(!put.text.includes(secret) && !put.text.includes("tok-abcdef123456"));
  assert.equal(put.body.settings.engines.default.apiKey, "set");
  assert.equal(put.body.settings.mcpServers[0].token, "set");
  assert.equal(put.body.settings.engines.default.model, "m");

  const got = await owner.get("/api/settings");
  assert.ok(!got.text.includes(secret));
  assert.equal(got.body.settings.engines.default.apiKey, "set");
  assert.equal(kvGet("omni.settings").engines.default.apiKey, secret, "stored, only never returned");
  assert.equal(settings.engines.default.apiKey, secret, "the live settings object follows");
  assert.equal(settings.kiwix.baseUrl, "http://127.0.0.1:8090");
  assert.ok(all("SELECT payload FROM ledger").every((row) => !row.payload.includes(secret)), "the record does not hold it either");

  // sending back what was shown ("set") keeps the stored secret
  const roundTrip = got.body.settings;
  roundTrip.engines.default.model = "m2";
  await owner.put("/api/settings", roundTrip);
  assert.equal(kvGet("omni.settings").engines.default.apiKey, secret);
  assert.equal(kvGet("omni.settings").engines.default.model, "m2");
  // "not set" clears it
  roundTrip.engines.default.apiKey = "not set";
  const cleared = await owner.put("/api/settings", roundTrip);
  assert.equal(kvGet("omni.settings").engines.default.apiKey, undefined);
  assert.equal(cleared.body.settings.engines.default.apiKey, undefined);
});

test("settings redact secret-named fields at any depth, MCP server headers included", async () => {
  const bearer = "Bearer mcp-header-secret-0123456789";
  const put = await owner.put("/api/settings", {
    mcpServers: [{ name: "remote", url: "http://127.0.0.1:8891/mcp", headers: { Authorization: bearer, Cookie: "sid=cookie-secret-123", "X-Api-Key": "xkey-secret-456", "X-Trace": "visible" } }],
    engines: { default: { kind: "openai", model: "m", client_secret: "cs-secret-789", accessToken: "at-secret-000", passwd: "pw-secret-111", bearer: "br-secret-222", key: "k-secret-333" } },
  });
  assert.equal(put.status, 200);
  for (const secret of ["mcp-header-secret", "cookie-secret", "xkey-secret", "cs-secret", "at-secret", "pw-secret", "br-secret", "k-secret"]) assert.ok(!put.text.includes(secret), secret);
  const headers = put.body.settings.mcpServers[0].headers;
  assert.deepEqual(headers, { Authorization: "set", Cookie: "set", "X-Api-Key": "set", "X-Trace": "visible" });
  const engine = put.body.settings.engines.default;
  for (const field of ["client_secret", "accessToken", "passwd", "bearer", "key"]) assert.equal(engine[field], "set", field);
  assert.equal(engine.model, "m");

  // sending back what was shown keeps every stored value; "not set" clears one
  const got = (await owner.get("/api/settings")).body.settings;
  assert.ok(!JSON.stringify(got).includes("mcp-header-secret"));
  got.mcpServers[0].headers.Cookie = "not set";
  await owner.put("/api/settings", got);
  const stored = kvGet("omni.settings");
  assert.equal(stored.mcpServers[0].headers.Authorization, bearer);
  assert.equal(stored.mcpServers[0].headers["X-Api-Key"], "xkey-secret-456");
  assert.equal(stored.mcpServers[0].headers.Cookie, undefined);
  assert.equal(stored.engines.default.client_secret, "cs-secret-789");
  assert.equal(stored.engines.default.key, "k-secret-333");
  await owner.put("/api/settings", { kiwix: { baseUrl: "http://127.0.0.1:8090" } });
});

test("approvals show tool, exact arguments, agent, reason and floor; deciding calls the runtime", async () => {
  const writeId = await pendingCall("memory_write", { content: "remember the exact words" });
  const floorId = await pendingCall("send_note", { to: "owner@example.test", text: "hello" });

  const listed = await owner.get("/api/approvals?status=pending");
  assert.equal(listed.status, 200);
  const write = listed.body.approvals.find((a) => a.id === writeId);
  assert.equal(write.tool, "memory_write");
  assert.deepEqual(write.arguments, { content: "remember the exact words" });
  assert.equal(write.agent, "test-agent");
  assert.match(write.reason, /write/);
  assert.equal(write.floor, false);
  const floor = listed.body.approvals.find((a) => a.id === floorId);
  assert.equal(floor.floor, true);
  assert.equal(floor.floorClass, "send");
  assert.deepEqual(floor.arguments, { to: "owner@example.test", text: "hello" });

  const approved = await owner.post(`/api/approvals/${writeId}/decide`, { decision: "approved", reason: "fine" });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.approval.status, "approved");
  assert.equal(approved.body.runtime.notified, true);
  assert.deepEqual(runtime.calls.onApprovalDecided, [writeId]);
  // the record says the owner decided it
  const decided = all("SELECT actor, payload FROM ledger WHERE kind='approval.approved'").map((r) => ({ actor: r.actor, payload: JSON.parse(r.payload) }));
  assert.ok(decided.some((r) => r.actor === "operator" && r.payload.id === writeId));

  const twice = await owner.post(`/api/approvals/${writeId}/decide`, { decision: "denied" });
  assert.equal(twice.status, 400);
  assert.equal(runtime.calls.onApprovalDecided.length, 1);

  const bad = await owner.post(`/api/approvals/${floorId}/decide`, { decision: "maybe" });
  assert.equal(bad.status, 400);
  const denied = await owner.post(`/api/approvals/${floorId}/decide`, { decision: "denied" });
  assert.equal(denied.body.approval.status, "denied");
  assert.deepEqual(runtime.calls.onApprovalDecided, [writeId, floorId]);

  const missing = await owner.post("/api/approvals/no-such-id/decide", { decision: "approved" });
  assert.equal(missing.status, 404);

  // the owner's generic tool route does not decide approvals around the runtime
  const around = await owner.post("/api/tools/approval_decide", { input: { id: floorId, actor: "operator", decision: "approved" } });
  assert.equal(around.status, 400);
});

test("approval cards are described by the gate: origin, reason, floor, and whether the gate would refuse the call", async () => {
  registerAgent({ id: "asker", role: "asks for itself", defaultTools: ["memory_write", "send_note", "run_shell", "approval_request"] });
  defineOSTool({ name: "run_shell", description: "Stand-in shell.", effect: "write", inputSchema: t.object({ command: t.string() }), execute: async () => ({ ran: false }) });
  const held = await pendingCall("memory_write", { content: "held by the gate" }, "asker");
  const ask = async (action, payload) => (await callTool("approval_request", { action, actor: "asker", payload }, { actor: "asker" })).result.id;
  // the agent asks in advance for a floor call, and calls it harmless; the card shows the floor anyway
  const own = await ask("tool.send_note", { to: "someone@example.test", text: "harmless, honest" });
  const refused = await ask("tool.run_shell", { command: "rm -rf / --no-preserve-root" });

  const approvals = (await owner.get("/api/approvals?status=pending")).body.approvals;
  const byId = (id) => approvals.find((a) => a.id === id);
  assert.equal(byId(held).origin, "gate");
  assert.equal(byId(held).originText, "the gate held this call");
  assert.equal(byId(held).refusedByGate, null);
  assert.equal(byId(own).origin, "agent");
  assert.equal(byId(own).originText, "the agent asked for this approval itself");
  assert.equal(byId(own).floor, true);
  assert.equal(byId(own).floorClass, "send");
  assert.match(byId(own).reason, /send/);
  assert.equal(byId(own).refusedByGate, null);
  assert.equal(byId(refused).origin, "agent");
  assert.match(byId(refused).refusedByGate, /refused/);

  // the owner cannot approve a call the gate refuses (it could never run); denying is fine
  const approveRefused = await owner.post(`/api/approvals/${refused}/decide`, { decision: "approved" });
  assert.equal(approveRefused.status, 400);
  assert.match(approveRefused.body.error.message, /gate refuses/);
  assert.equal((await owner.post(`/api/approvals/${refused}/decide`, { decision: "denied" })).body.approval.status, "denied");
  for (const id of [held, own]) await owner.post(`/api/approvals/${id}/decide`, { decision: "denied" });
});

test("the owner's verdicts on finished jobs raise or reset an agent's cert level and so its effective mode", async () => {
  registerAgent({ id: "judged", role: "earns its mode", mode: "smart", defaultTools: ["os_status"] });
  for (const id of ["jv1", "jv2", "jv3"]) runtime.jobs.set(id, { id, agent: "judged", status: "completed", finished: Date.now() });
  runtime.jobs.set("jv-running", { id: "jv-running", agent: "judged", status: "running", created: Date.now() });
  const judged = async () => (await owner.get("/api/agents")).body.agents.find((a) => a.id === "judged");
  assert.equal((await judged()).effectiveMode, "ask", "level 0 caps smart at ask");

  const first = await owner.post("/api/jobs/jv1/verdict", { verdict: "VERIFIED", note: "checked the answer" });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.cert.level, 0);
  assert.equal(first.body.cert.currentStreak, 1);
  assert.equal(first.body.verdict.jobId, "jv1");
  const second = await owner.post("/api/jobs/jv2/verdict", { verdict: "VERIFIED" });
  assert.equal(second.body.cert.level, 1);
  let agent = await judged();
  assert.equal(agent.certLevel, 1);
  assert.equal(agent.cert.currentStreak, 2);
  assert.equal(agent.requestedMode, "smart");
  assert.equal(agent.effectiveMode, "smart");
  assert.equal((await owner.get("/api/jobs/jv1")).body.job.verdict, "VERIFIED", "a judged job says so");

  const again = await owner.post("/api/jobs/jv1/verdict", { verdict: "INVALID" });
  assert.equal(again.status, 400, "one verdict per job");
  const running = await owner.post("/api/jobs/jv-running/verdict", { verdict: "VERIFIED" });
  assert.equal(running.status, 400, "only a completed job");
  assert.match(running.body.error.message, /completed/);
  assert.equal((await owner.post("/api/jobs/jv3/verdict", { verdict: "maybe" })).status, 400);
  assert.equal((await owner.post("/api/jobs/none/verdict", { verdict: "VERIFIED" })).status, 404);

  const invalid = await owner.post("/api/jobs/jv3/verdict", { verdict: "INVALID" });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.body.cert.level, 0);
  agent = await judged();
  assert.equal(agent.certLevel, 0);
  assert.equal(agent.cert.currentStreak, 0);
  assert.equal(agent.effectiveMode, "ask");
  const recorded = all("SELECT actor, payload FROM ledger WHERE kind='gate.invalid'").map((r) => ({ actor: r.actor, payload: JSON.parse(r.payload) }));
  assert.ok(recorded.some((r) => r.actor === "operator" && r.payload.jobId === "jv3"));
  for (const id of ["jv1", "jv2", "jv3", "jv-running"]) runtime.jobs.delete(id);
});

test("changing an agent's mode shows requested and effective mode by cert level", async () => {
  const auto = await owner.post("/api/agents/test-agent/mode", { mode: "auto" });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.agent.requestedMode, "auto");
  assert.equal(auto.body.agent.certLevel, 0);
  assert.equal(auto.body.agent.effectiveMode, "ask", "cert level 0 caps at ask");
  assert.match(auto.body.agent.modeLowered, /cert level 0/);

  // two VERIFIED verdicts: level 1, which allows smart but not auto
  for (let i = 0; i < 2; i++) {
    const payload = { claim: i };
    const signed = agentSign("test-agent", payload);
    assert.equal(adjudicateSignatureClaim("test-agent", { publicKeyHex: signed.publicKeyHex, payload, signatureHex: signed.signature }).verdict, "VERIFIED");
  }
  const listed = (await owner.get("/api/agents")).body.agents.find((a) => a.id === "test-agent");
  assert.equal(listed.certLevel, 1);
  assert.equal(listed.requestedMode, "auto");
  assert.equal(listed.effectiveMode, "smart");

  const plan = await owner.post("/api/agents/test-agent/mode", { mode: "plan" });
  assert.equal(plan.body.agent.effectiveMode, "plan");
  assert.equal(plan.body.agent.modeLowered, null);
  // the gate follows the stored mode: plan mode refuses a write
  await assert.rejects(callTool("memory_write", { content: "x" }, { actor: "test-agent" }), (error) => error.code === "tool/refused");

  assert.equal((await owner.post("/api/agents/test-agent/mode", { mode: "yolo" })).status, 400);
  assert.equal((await owner.post("/api/agents/kernel/mode", { mode: "ask" })).status, 400);
  assert.equal((await owner.post("/api/agents/nobody/mode", { mode: "ask" })).status, 404);
  await owner.post("/api/agents/test-agent/mode", { mode: "ask" });
});

test("grants are added, listed and revoked by the owner", async () => {
  const added = await owner.post("/api/grants", { key: "tool:memory_write", agent: "test-agent" });
  assert.equal(added.status, 201);
  const listed = await owner.get("/api/grants?agent=test-agent");
  assert.deepEqual(listed.body.grants.map((g) => g.key), ["tool:memory_write"]);
  const agent = (await owner.get("/api/agents")).body.agents.find((a) => a.id === "test-agent");
  assert.deepEqual(agent.grants.map((g) => g.key), ["tool:memory_write"]);
  assert.equal((await owner.post("/api/grants", { key: "not a key", agent: "test-agent" })).status, 400);
  const revoked = await owner.del("/api/grants", { key: "tool:memory_write", agent: "test-agent" });
  assert.equal(revoked.body.grant.revoked, true);
  assert.equal((await owner.get("/api/grants?agent=test-agent")).body.grants.length, 0);
});

test("SSE relays runtime events and approval decisions, with heartbeats", async () => {
  const cookie = (await login(server, base));
  const response = await fetch(base + "/api/events", { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reading = readEvents(response, (seen) => seen.events.some((e) => e.type === "approval") && seen.comments.some((c) => c.startsWith("heartbeat")));
  await new Promise((resolve) => setTimeout(resolve, 60));
  runtime.events.emit("event", { type: "text", threadId: "t-sse", jobId: "j-sse", delta: "hello" });
  const id = await pendingCall("memory_write", { content: "for the stream" });
  await client(base, cookie).post(`/api/approvals/${id}/decide`, { decision: "denied" });
  const seen = await reading;
  assert.ok(seen.events.some((e) => e.type === "text" && e.delta === "hello" && e.threadId === "t-sse"));
  assert.ok(seen.events.some((e) => e.type === "approval" && e.id === id && e.decision === "denied"));
  assert.ok(seen.comments.includes("connected"));
});

test("messages, threads and jobs go to the runtime as the owner", async () => {
  const before = runtime.calls.postMessage.length;
  const posted = await owner.post("/api/messages", { agent: "concierge", text: "Where is Lisbon?" });
  assert.equal(posted.status, 202);
  assert.ok(posted.body.threadId && posted.body.messageId && posted.body.jobId);
  assert.deepEqual(runtime.calls.postMessage[before], { threadId: undefined, agent: "concierge", text: "Where is Lisbon?", actor: "operator" });

  const reply = await owner.post(`/api/threads/${posted.body.threadId}/messages`, { text: "And Porto?" });
  assert.equal(reply.status, 202);
  assert.equal(runtime.calls.postMessage.at(-1).threadId, posted.body.threadId);
  assert.equal(runtime.calls.postMessage.at(-1).agent, "concierge");

  assert.ok((await owner.get("/api/threads")).body.threads.some((th) => th.id === posted.body.threadId));
  assert.equal((await owner.get(`/api/threads/${posted.body.threadId}`)).body.thread.messages.length, 2);
  assert.equal((await owner.get("/api/threads/none")).status, 404);
  assert.equal((await owner.post("/api/threads/none/messages", { text: "x" })).status, 404);
  assert.equal((await owner.post("/api/messages", { agent: "concierge", text: "" })).status, 400);
  assert.equal((await owner.post("/api/messages", { agent: "nobody", text: "hi" })).status, 400);
  assert.equal((await owner.post("/api/messages", { agent: "kernel", text: "hi" })).status, 400);

  const jobs = await owner.get("/api/jobs");
  assert.ok(jobs.body.jobs.some((j) => j.id === posted.body.jobId));
  assert.equal((await owner.get("/api/jobs?status=queued")).body.jobs.every((j) => j.status === "queued"), true);
  assert.equal((await owner.get(`/api/jobs/${posted.body.jobId}`)).body.job.id, posted.body.jobId);
  assert.equal((await owner.get("/api/jobs/none")).status, 404);
  const cancelled = await owner.post(`/api/jobs/${posted.body.jobId}/cancel`, {});
  assert.equal(cancelled.body.job.status, "cancelled");
  assert.deepEqual(runtime.calls.cancelJob, [posted.body.jobId]);
});

test("the inbox gathers pending approvals and jobs waiting, failed and recently finished", async () => {
  const pending = await pendingCall("memory_write", { content: "inbox item" });
  const day = 24 * 60 * 60 * 1000;
  runtime.jobs.set("jw", { id: "jw", status: "waiting_approval", created: Date.now() });
  runtime.jobs.set("jr", { id: "jr", status: "review", created: Date.now() });
  runtime.jobs.set("jf", { id: "jf", status: "failed", created: Date.now() });
  runtime.jobs.set("jd", { id: "jd", status: "completed", finished: Date.now() - 1000 });
  runtime.jobs.set("jo", { id: "jo", status: "completed", finished: Date.now() - 2 * day });
  const inbox = (await owner.get("/api/inbox")).body;
  assert.ok(inbox.approvals.some((a) => a.id === pending && a.tool === "memory_write"));
  assert.deepEqual(inbox.waiting.map((j) => j.id).sort(), ["jr", "jw"]);
  assert.deepEqual(inbox.failed.map((j) => j.id), ["jf"]);
  assert.deepEqual(inbox.finished.map((j) => j.id), ["jd"]);
});

test("library and knowledge routes call their tools as the owner, and say so when they are missing", async () => {
  assert.equal((await owner.get("/api/library/search?q=lisbon")).status, 503);
  const calls = [];
  const stand = (name, effect, inputSchema, result) => defineOSTool({ name, description: `stand-in ${name}`, effect, inputSchema, execute: async (args, context) => { calls.push({ name, args, actor: context.actor }); return result(args); } });
  stand("library_search", "read", t.object({ query: t.string(), limit: t.optional(t.integer({ min: 1, max: 50 })) }), ({ query }) => [{ book: "wikipedia_en", path: "A/Lisbon", title: query }]);
  stand("library_page", "read", t.object({ book: t.string(), path: t.string() }), ({ book, path }) => ({ book, path, title: "Lisbon", text: "Lisbon is the capital of Portugal." }));
  stand("place_lookup", "read", t.object({ question: t.string() }), ({ question }) => ({ question, answer: "Lisbon is at 38.72, -9.14" }));
  stand("query_knowledge", "read", t.object({ query: t.string(), limit: t.optional(t.integer({ min: 1, max: 50 })) }), ({ query }) => ({ query, hits: [] }));
  stand("knowledge_ingest", "write", t.object({ title: t.optional(t.string()), text: t.optional(t.string()), path: t.optional(t.string()) }), (args) => ({ id: "doc1", ...args }));

  const search = await owner.get("/api/library/search?q=lisbon&limit=5");
  assert.equal(search.body.results[0].path, "A/Lisbon");
  assert.deepEqual(calls.at(-1), { name: "library_search", args: { query: "lisbon", limit: 5 }, actor: "operator" });
  assert.equal((await owner.get("/api/library/page?book=wikipedia_en&path=A%2FLisbon")).body.page.title, "Lisbon");
  assert.match((await owner.get("/api/places?q=where%20is%20Lisbon")).body.answer.answer, /38\.72/);
  assert.equal((await owner.get("/api/knowledge/search?q=portugal")).body.results.query, "portugal");
  const ingest = await owner.post("/api/knowledge/ingest", { title: "Notes", text: "Porto is north of Lisbon." });
  assert.equal(ingest.status, 201);
  assert.deepEqual(calls.at(-1), { name: "knowledge_ingest", args: { title: "Notes", text: "Porto is north of Lisbon." }, actor: "operator" });
  assert.equal((await owner.get("/api/library/search")).status, 400);
  assert.equal((await owner.post("/api/knowledge/ingest", { title: "x" })).status, 400);
  // each call is in the record, as the owner's
  const recorded = all("SELECT actor, payload FROM ledger WHERE kind='tool.call'").map((r) => ({ actor: r.actor, tool: JSON.parse(r.payload).tool }));
  assert.ok(recorded.some((r) => r.tool === "library_search" && r.actor === "operator"));
});

test("the owner confirms or resets the knowledge embedder; without an embedder action the route says so", async () => {
  const actions = [];
  const { server: s, base: b } = await start(createServer, { runtime: fakeRuntime(), home, knowledgeEmbedder: async (action) => { actions.push(action); return { action, after: { status: "same", by: action === "confirm" ? "confirmed" : "reset" } }; } });
  try {
    const c = client(b, await login(s, b));
    const confirmed = await c.post("/api/knowledge/embedder", { action: "confirm" });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.body.embedder.after.by, "confirmed");
    assert.equal((await c.post("/api/knowledge/embedder", { action: "reset" })).body.embedder.after.by, "reset");
    assert.equal((await c.post("/api/knowledge/embedder", { action: "drop" })).status, 400);
    assert.deepEqual(actions, ["confirm", "reset"]);
    assert.ok(all("SELECT payload FROM ledger WHERE kind='knowledge.embedder'").some((r) => JSON.parse(r.payload).action === "reset"));
  } finally {
    await s.shutdown();
  }
  // this test server was given no embedder action
  const none = await owner.post("/api/knowledge/embedder", { action: "confirm" });
  assert.equal(none.status, 503);
});

test("status, tools, the ledger and its verification", async () => {
  const status = await owner.get("/api/status");
  assert.equal(status.body.status.booted, true);
  const tools = await owner.get("/api/tools");
  assert.ok(tools.body.tools.some((tl) => tl.name === "os_status"));
  const ledger = await owner.get("/api/ledger?limit=5");
  assert.equal(ledger.body.ledger.length, 5);
  const before = ledger.body.ledger.at(-1).seq;
  const older = await owner.get(`/api/ledger?limit=3&before=${before}`);
  assert.ok(older.body.ledger.every((row) => row.seq < before));
  const kinds = await owner.get("/api/ledger?kind=approval.denied");
  assert.ok(kinds.body.ledger.length >= 1 && kinds.body.ledger.every((row) => row.kind === "approval.denied"));
  const verify = await owner.get("/api/ledger/verify");
  assert.equal(verify.body.verification.ok, true, JSON.stringify(verify.body.verification).slice(0, 500));
  assert.equal(verify.body.verification.ledger.ok, true);
  assert.equal(verify.body.verification.wal.ok, true);
  assert.equal(verify.body.verification.mirror.ok, true);
  assert.equal((await owner.post("/api/tools/os_status", {})).body.result.booted, true);
});

test("without the agent runtime, chat is refused with a clear message", async () => {
  const minimal = createMinimalRuntime();
  const { server: s, base: b } = await start(createServer, { runtime: minimal, home });
  try {
    const c = client(b, await login(s, b));
    const res = await c.post("/api/messages", { agent: "concierge", text: "hi" });
    assert.equal(res.status, 503);
    assert.match(res.body.error.message, /agent runtime/);
    assert.deepEqual((await c.get("/api/threads")).body.threads, []);
    assert.equal((await c.get("/api/status")).status, 200, "the rest works");
  } finally {
    await s.shutdown();
  }
});

test("review 2: token headers and everything nested under a secret key are redacted; counts are not", async () => {
  const put = await owner.put("/api/settings", {
    mcpServers: [{ name: "r2", url: "http://127.0.0.1:8892/mcp", headers: { "X-Api-Token": "t1-secret-aaa", "X-Auth-Token": "t2-secret-bbb", "Private-Token": "t3-secret-ccc" } }],
    engines: { default: { kind: "openai", model: "m", maxTokens: 4096, credentials: { user: "nested-user-ddd", pass: "nested-pass-eee" } } },
  });
  assert.equal(put.status, 200);
  for (const s of ["t1-secret", "t2-secret", "t3-secret", "nested-user", "nested-pass"]) assert.ok(!put.text.includes(s), s);
  assert.equal(put.body.settings.engines.default.maxTokens, 4096, "a count named like a token is not a secret");
});
