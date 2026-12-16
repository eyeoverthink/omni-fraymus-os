import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-http-test-"));

// The HTTP side is server/app.mjs (server/core-api.mjs was absorbed into it):
// the owner signs in with a launch link, and the core's tools are reached as
// the owner through POST /api/tools/:name.
const { createServer } = await import("../../server/app.mjs");
const { createMinimalRuntime } = await import("../../server/minimal-runtime.mjs");
const { bootKernel } = await import("../../core/boot.mjs");

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

test("HTTP API exposes boot, agents, processes, workflows, transmuter, and ledger verification", async () => {
  bootKernel();
  const server = createServer({ runtime: createMinimalRuntime() });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const launch = await fetch(base + server.auth.launchUrl(), { redirect: "manual" });
  assert.equal(launch.status, 302);
  const cookie = launch.headers.get("set-cookie").split(";")[0];
  const get = async (path) => {
    const response = await fetch(base + path, { headers: { cookie } });
    return { status: response.status, body: await response.json() };
  };
  const post = async (path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: base, ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  // a core tool, called as the owner
  const tool = async (name, input) => post(`/api/tools/${name}`, { input });

  const index = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") || "", /text\/html/);
  assert.match(await index.text(), /Omni Fraymus OS/);
  const css = await fetch(`${base}/styles.css`, { headers: { cookie } });
  assert.equal(css.status, 200);
  const traversal = await fetch(`${base}/../package.json`, { headers: { cookie } });
  assert.ok([403, 404].includes(traversal.status));

  assert.equal((await tool("os_boot", {})).status, 200);
  assert.equal((await get("/api/agents")).body.agents.length, 10);
  // a mutation without the page's own Origin is refused
  const forbidden = await fetch(`${base}/api/tools/process_submit`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ input: { kind: "custom", payload: "x" } }),
  });
  assert.equal(forbidden.status, 403);

  const submitted = await tool("process_submit", { kind: "support-diagnosis", payload: "check boot" });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.result.status, "queued");
  await new Promise((resolve) => setTimeout(resolve, 120));
  const processRow = await tool("process_list", { id: submitted.body.result.id });
  assert.equal(processRow.body.result.status, "completed");

  const workflow = await tool("workflow_register", { name: "http-shout", chain: ["text.trim", "text.uppercase"], sampleInput: " hello " });
  assert.equal(workflow.status, 200);
  const run = await tool("workflow_run", { workflow: "http-shout", input: " ok " });
  assert.equal(run.body.result.output, "OK");

  const transmutation = await tool("transmuter_transmute", { source: "let x = 2\nx + 3", targets: ["eval", "js"] });
  assert.equal(transmutation.body.result.verification.js.pass, true);
  assert.equal((await get("/api/ledger/verify")).body.verification.ok, true);
  await server.shutdown();
});

test("MCP stdio gateway initializes, lists typed tools, calls tools, and reports validation failures", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-mcp-test-"));
  const child = spawn(process.execPath, ["server/mcp-gateway.mjs", "--actor", "baremetal-guide"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: { ...process.env, AGENTIC_OS_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // whatever happens below, the gateway does not outlive the test: a failed
  // assertion used to leave it running and the whole suite waiting on it
  t.after(() => child.kill());
  let buffer = "";
  const pending = new Map();
  let sequence = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    // generous: the first call waits for a fresh boot, whose disk flushes are
    // slow when other test files are writing at the same time
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30000).unref();
  });

  const init = await call("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.name, "agentic-os");
  const list = await call("tools/list");
  // only the tools the agent holds, never the approval tools
  const listed = list.result.tools.map((tool) => tool.name);
  assert.ok(listed.length >= 10, listed.join(", "));
  assert.ok(listed.includes("memory_write") && listed.includes("approval_list"));
  assert.ok(!listed.includes("approval_request") && !listed.includes("approval_decide") && !listed.includes("transmuter_transmute"));
  // booting is a write the gateway already did at start; an agent reads status
  const status = await call("tools/call", { name: "os_status", arguments: {} });
  assert.equal(status.result.isError, false);
  assert.equal(status.result.structuredContent.result.counts.agents, 10);
  const boot = await call("tools/call", { name: "os_boot", arguments: {} });
  assert.equal(boot.result.structuredContent.error.code, "tool/approval-required", "an agent's boot request waits for the owner");
  // an agent's write waits for the owner; the request records who asked,
  // which proves the gateway's locked actor reached the tool path
  const memory = await call("tools/call", { name: "memory_write", arguments: { content: "actor propagation proof" } });
  assert.equal(memory.result.isError, true);
  assert.equal(memory.result.structuredContent.error.code, "tool/approval-required");
  const approvals = await call("tools/call", { name: "approval_list", arguments: { status: "pending" } });
  assert.equal(approvals.result.isError, false);
  const request = approvals.result.structuredContent.result.find((a) => a.action === "tool.memory_write");
  assert.equal(request.actor, "baremetal-guide");
  assert.equal(request.payload.content, "actor propagation proof");
  const bad = await call("tools/call", { name: "process_submit", arguments: { kind: "bad" } });
  assert.equal(bad.result.isError, true);
  assert.equal(bad.result.structuredContent.error.code, "tool/invalid-input");
  child.kill();
});
