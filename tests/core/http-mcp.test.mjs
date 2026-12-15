import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-http-test-"));

const { createServer } = await import("../../server/core-api.mjs");

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

test("HTTP API exposes boot, agents, processes, workflows, transmuter, and ledger verification", async () => {
  const server = createServer();
  const port = await listen(server);
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.json() };
  };
  const post = async (path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agentic-os": "1", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") || "", /text\/html/);
  assert.match(await index.text(), /Agentic OS Operator/);
  const css = await fetch(`http://127.0.0.1:${port}/styles.css`);
  assert.equal(css.status, 200);
  const traversal = await fetch(`http://127.0.0.1:${port}/../package.json`);
  assert.ok([403, 404].includes(traversal.status));

  assert.equal((await get("/api/boot")).status, 200);
  assert.equal((await get("/api/agents")).body.agents.length, 10);
  const forbidden = await fetch(`http://127.0.0.1:${port}/api/processes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "custom", payload: "x" }),
  });
  assert.equal(forbidden.status, 403);

  const submitted = await post("/api/processes", { kind: "support-diagnosis", payload: "check boot" });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.body.process.status, "queued");
  await new Promise((resolve) => setTimeout(resolve, 120));
  const processRow = await get(`/api/processes/${submitted.body.process.id}`);
  assert.equal(processRow.body.process.status, "completed");

  const workflow = await post("/api/workflows", { name: "http-shout", chain: ["text.trim", "text.uppercase"], sampleInput: " hello " });
  assert.equal(workflow.status, 201);
  const run = await post("/api/workflows/run", { workflow: "http-shout", input: " ok " });
  assert.equal(run.body.run.output, "OK");

  const transmutation = await post("/api/transmuter/transmute", { source: "let x = 2\nx + 3", targets: ["eval", "js"] });
  assert.equal(transmutation.body.transmutation.verification.js.pass, true);
  assert.equal((await get("/api/ledger/verify")).body.verification.ok, true);
  server.close();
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
  assert.ok(list.result.tools.length >= 21);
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
