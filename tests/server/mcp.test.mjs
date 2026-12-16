import test from "node:test";
import assert from "node:assert/strict";
import { freshHome, fakeRuntime, start, login, client } from "./helpers.mjs";

const home = freshHome("mcp");
process.env.OMNI_HOME = home;

const { createServer } = await import("../../server/app.mjs");
const { all } = await import("../../core/store.mjs");
const { getApproval } = await import("../../core/approvals.mjs");
const { bootKernel } = await import("../../core/boot.mjs");
bootKernel();

const runtime = fakeRuntime();
const { server, base } = await start(createServer, { runtime, settings: {}, home });
test.after(() => server.shutdown());
const owner = client(base, await login(server, base));

let sequence = 0;
async function mcp(token, method, params = {}, headers = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function newToken(agent, label = "test") {
  const res = await owner.post("/api/agent-tokens", { agent, label });
  assert.equal(res.status, 201, res.text);
  return res.body.token;
}

test("the owner makes scoped agent tokens; they are shown once and stored hashed", async () => {
  const made = await newToken("baremetal-guide", "outside agent");
  assert.match(made.token, /^omni_at_/);
  assert.equal(made.agent, "baremetal-guide");
  const listed = await owner.get("/api/agent-tokens");
  const row = listed.body.tokens.find((tk) => tk.id === made.id);
  assert.equal(row.agent, "baremetal-guide");
  assert.equal(row.label, "outside agent");
  assert.ok(!listed.text.includes(made.token), "the token is never listed");
  const stored = all("SELECT hash FROM agent_tokens WHERE id=?", made.id)[0].hash;
  assert.notEqual(stored, made.token);
  assert.equal(stored, server.auth.hash(made.token));
  assert.equal((await owner.post("/api/agent-tokens", { agent: "kernel" })).status, 400);
  assert.equal((await owner.post("/api/agent-tokens", { agent: "operator" })).status, 400);
  assert.equal((await owner.post("/api/agent-tokens", { agent: "nobody" })).status, 400);
  // an agent token is not an owner session
  const asOwner = await fetch(`${base}/api/approvals`, { headers: { authorization: `Bearer ${made.token}` } });
  assert.equal(asOwner.status, 401);
});

test("/mcp needs a valid token", async () => {
  assert.equal((await mcp(null, "tools/list")).status, 401);
  assert.equal((await mcp("omni_at_made-up", "tools/list")).status, 401);
  assert.equal((await mcp("not-even-the-shape", "tools/list")).status, 401);
  const get = await fetch(`${base}/mcp`);
  assert.equal(get.status, 405);
  const { token } = await newToken("baremetal-guide");
  const foreign = await mcp(token, "ping", {}, { origin: "http://evil.example" });
  assert.equal(foreign.status, 403, "a browser page on another origin is refused");
  assert.equal((await mcp(token, "ping")).status, 200, "a program sending no Origin is fine: the token is the credential");
});

test("a token acts as its agent: reads run, writes wait for the owner, then run once", async () => {
  const { token } = await newToken("baremetal-guide");
  const init = await mcp(token, "initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.body.result.serverInfo.name, "omni-fraymus-os");
  assert.match(init.body.result.instructions, /baremetal-guide/);

  const list = await mcp(token, "tools/list");
  const names = list.body.result.tools.map((tl) => tl.name);
  assert.ok(names.includes("memory_write") && names.includes("os_status"));
  assert.ok(!names.includes("approval_decide"));
  assert.ok(!names.includes("agent_register"), "only the tools this agent holds are offered");

  const status = await mcp(token, "tools/call", { name: "os_status", arguments: {} });
  assert.equal(status.body.result.isError, false);
  assert.equal(status.body.result.structuredContent.result.booted, true);

  const args = { content: "written over /mcp" };
  const write = await mcp(token, "tools/call", { name: "memory_write", arguments: args });
  assert.equal(write.body.result.isError, true);
  const error = write.body.result.structuredContent.error;
  assert.equal(error.code, "tool/approval-required");
  const approvalId = error.approvalId;
  assert.ok(approvalId);

  const pending = (await owner.get("/api/approvals?status=pending")).body.approvals.find((a) => a.id === approvalId);
  assert.equal(pending.agent, "baremetal-guide", "the call acted as the token's agent");
  assert.equal(pending.tool, "memory_write");
  assert.deepEqual(pending.arguments, args);
  const paused = all("SELECT actor FROM ledger WHERE kind='tool.paused' AND json_extract(payload,'$.approvalId')=?", approvalId);
  assert.deepEqual(paused.map((r) => r.actor), ["baremetal-guide"]);
  assert.equal(all("SELECT count(*) n FROM memory WHERE content=?", args.content)[0].n, 0, "nothing was written yet");

  // a different argument is not covered by the approval
  const decided = await owner.post(`/api/approvals/${approvalId}/decide`, { decision: "approved" });
  assert.equal(decided.status, 200);
  assert.deepEqual(runtime.calls.onApprovalDecided, [approvalId]);
  const tampered = await mcp(token, "tools/call", { name: "memory_write", arguments: { content: "something else" }, _meta: { approvalId } });
  assert.equal(tampered.body.result.isError, true);

  const again = await mcp(token, "tools/call", { name: "memory_write", arguments: args, _meta: { approvalId } });
  assert.equal(again.body.result.isError, false, JSON.stringify(again.body));
  const rows = all("SELECT agent FROM memory WHERE content=?", args.content);
  assert.deepEqual(rows.map((r) => r.agent), ["baremetal-guide"]);
  const replay = await mcp(token, "tools/call", { name: "memory_write", arguments: args, _meta: { approvalId } });
  assert.equal(replay.body.result.isError, true, "single use");

  // a tool the agent does not hold is refused by the core, and recorded
  const denied = await mcp(token, "tools/call", { name: "agent_register", arguments: { agent: { id: "x", role: "y" } } });
  assert.equal(denied.body.result.structuredContent.error.code, "tool/capability-denied");
});

test("approval_decide is not reachable through /mcp", async () => {
  const { token } = await newToken("baremetal-guide");
  const write = await mcp(token, "tools/call", { name: "memory_write", arguments: { content: "try to approve myself" } });
  const approvalId = write.body.result.structuredContent.error.approvalId;
  const attempt = await mcp(token, "tools/call", { name: "approval_decide", arguments: { id: approvalId, actor: "operator", decision: "approved" } });
  assert.ok(attempt.body.error, "a JSON-RPC error, not a tool call");
  assert.match(attempt.body.error.message, /not offered/);
  assert.equal(getApproval(approvalId).status, "pending");
  // in a batch too, and under any _meta
  const batch = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "approval_decide", arguments: { id: approvalId, actor: "operator", decision: "approved" }, _meta: { actor: "operator" } } },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]),
  });
  const replies = await batch.json();
  assert.equal(replies.length, 2);
  assert.ok(replies[0].error);
  assert.deepEqual(replies[1].result, {});
  assert.equal(getApproval(approvalId).status, "pending");
  assert.equal(all("SELECT count(*) n FROM ledger WHERE kind='approval.approved' AND json_extract(payload,'$.id')=?", approvalId)[0].n, 0);
});

test("a revoked token is refused", async () => {
  const made = await newToken("baremetal-guide", "to revoke");
  assert.equal((await mcp(made.token, "ping")).status, 200);
  const revoked = await owner.del(`/api/agent-tokens/${made.id}`);
  assert.equal(revoked.status, 200);
  const after = await mcp(made.token, "tools/call", { name: "os_status", arguments: {} });
  assert.equal(after.status, 401);
  assert.equal((await owner.del(`/api/agent-tokens/${made.id}`)).status, 404, "already revoked");
  const row = (await owner.get("/api/agent-tokens")).body.tokens.find((tk) => tk.id === made.id);
  assert.ok(row.revoked);
});
