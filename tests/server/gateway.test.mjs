// The stdio MCP gateway (npm run mcp) acts as one named agent, never as the
// owner, and every call it makes passes the gate as that agent.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { freshHome } from "./helpers.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const home = freshHome("gateway");
process.env.OMNI_HOME = home;

const { bootKernel } = await import("../../core/boot.mjs");
const { getApproval, decideApproval } = await import("../../core/approvals.mjs");
const { all } = await import("../../core/store.mjs");
bootKernel();

/** Start the gateway; resolves its exit when it refuses to start. */
function spawnGateway(args) {
  const child = spawn(process.execPath, ["server/mcp-gateway.mjs", ...args], {
    cwd: root,
    env: { ...process.env, OMNI_HOME: home, AGENTIC_OS_ACTOR: "operator" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { err += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve({ code, err: () => err, out: () => out })));
  const pending = new Map();
  let sequence = 0;
  child.stdout.on("data", (chunk) => {
    out += chunk;
    let index;
    while ((index = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, index);
      out = out.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => reject(new Error(`timeout waiting for ${method}; stderr: ${err}`)), 30000).unref();
  });
  return { child, exited, call };
}

/** A gateway that should refuse to start; one still running after 20 s is killed and reported. */
async function refused(args) {
  const { child, exited } = spawnGateway(args);
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 20000);
  const { code, err } = await exited;
  clearTimeout(timer);
  return { code, err: err() };
}

test("the gateway refuses to start without --actor (the environment does not name one)", async () => {
  const { code, err } = await refused([]);
  assert.equal(code, 2);
  assert.match(err, /--actor/);
});

test("the gateway refuses to act as the owner or the kernel", async () => {
  for (const actor of ["operator", "kernel"]) {
    const { code, err } = await refused(["--actor", actor]);
    assert.equal(code, 2, actor);
    assert.match(err, new RegExp(`cannot act as ${actor}`));
  }
  const missing = await refused(["--actor"]);
  assert.equal(missing.code, 2);
});

test("the gateway refuses an agent that is not registered", async () => {
  const { code, err } = await refused(["--actor", "nobody-registered"]);
  assert.equal(code, 2);
  assert.match(err, /not a registered agent/);
});

test("as an agent: writes wait for the owner, _meta.actor is ignored, approvals are not offered", async (t) => {
  const gw = spawnGateway(["--actor", "baremetal-guide"]);
  t.after(() => gw.child.kill());

  const init = await gw.call("initialize", { protocolVersion: "2025-03-26" });
  assert.match(init.result.instructions, /baremetal-guide/);

  const list = await gw.call("tools/list");
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("memory_write") && names.includes("os_status"));
  for (const name of ["approval_decide", "approval_request", "agent_register", "agent_card_import"]) assert.ok(!names.includes(name), `${name} is listed`);
  assert.ok(!names.includes("transmuter_transmute"), "a tool the agent does not hold is not listed");

  // a write waits for the owner, even when the client claims to be the owner
  const args = { content: "gateway write" };
  const write = await gw.call("tools/call", { name: "memory_write", arguments: args, _meta: { actor: "operator" } });
  assert.equal(write.result.isError, true);
  assert.equal(write.result.structuredContent.error.code, "tool/approval-required");
  const approvalId = write.result.structuredContent.error.approvalId;
  assert.equal(getApproval(approvalId).actor, "baremetal-guide", "the call acted as the gateway's agent, not _meta.actor");
  assert.equal(all("SELECT count(*) n FROM memory WHERE content=?", args.content)[0].n, 0);

  // approval_decide: not offered, and the call fails without reaching the core
  const decide = await gw.call("tools/call", { name: "approval_decide", arguments: { id: approvalId, actor: "operator", decision: "approved" }, _meta: { actor: "operator" } });
  assert.ok(decide.error, "a JSON-RPC error");
  assert.match(decide.error.message, /not offered/);
  assert.equal(getApproval(approvalId).status, "pending");
  const request = await gw.call("tools/call", { name: "approval_request", arguments: { action: "tool.memory_write", actor: "baremetal-guide", payload: args } });
  assert.ok(request.error);

  // a tool the agent does not hold is refused
  const notHeld = await gw.call("tools/call", { name: "agent_register", arguments: { agent: { id: "x", role: "y" } } });
  assert.ok(notHeld.error);
  const notHeld2 = await gw.call("tools/call", { name: "transmuter_transmute", arguments: { source: "1", targets: ["eval"] } });
  assert.ok(notHeld2.error);

  // the owner approves (in person, elsewhere); the same call with _meta.approvalId runs once
  decideApproval({ id: approvalId, actor: "operator", decision: "approved" });
  const other = await gw.call("tools/call", { name: "memory_write", arguments: { content: "other words" }, _meta: { approvalId } });
  assert.equal(other.result.isError, true, "other arguments are not covered");
  // an approval id in the arguments is not how it is presented
  const ran = await gw.call("tools/call", { name: "memory_write", arguments: args, _meta: { approvalId } });
  assert.equal(ran.result.isError, false, JSON.stringify(ran));
  assert.deepEqual(all("SELECT agent FROM memory WHERE content=?", args.content).map((r) => r.agent), ["baremetal-guide"]);
  const replay = await gw.call("tools/call", { name: "memory_write", arguments: args, _meta: { approvalId } });
  assert.equal(replay.result.isError, true, "single use");
});

test("review 2: the gateway offers an agent the Omni tools it holds", async (t) => {
  const { registerAgent } = await import("../../core/agents.mjs");
  registerAgent({ id: "gw-omni", role: "t", mode: "ask", defaultTools: ["run_shell", "library_search", "routine_list"] });
  const gw = spawnGateway(["--actor", "gw-omni"]);
  t.after(() => gw.child.kill());
  await gw.call("initialize", { protocolVersion: "2025-03-26" });
  const names = (await gw.call("tools/list")).result.tools.map((tool) => tool.name);
  for (const name of ["run_shell", "library_search", "routine_list"]) assert.ok(names.includes(name), `${name} is not listed`);
});
