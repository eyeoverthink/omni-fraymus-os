import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-smoke-"));
const { createServer } = await import("../../server/core-api.mjs");

const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function get(path) {
  const response = await fetch(base + path);
  const body = await response.json();
  assert.equal(response.ok, true, `${path}: ${JSON.stringify(body)}`);
  return body;
}
async function post(path, input) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agentic-os": "1" },
    body: JSON.stringify(input),
  });
  const body = await response.json();
  assert.equal(response.ok, true, `${path}: ${JSON.stringify(body)}`);
  return body;
}

const boot = await get("/api/boot");
assert.equal(boot.verification, undefined);
assert.equal(boot.ledger.ok, true);

const workflow = await post("/api/workflows", {
  name: "smoke-shout",
  chain: ["text.trim", "text.uppercase"],
  sampleInput: "  agentic os  ",
});
assert.equal(workflow.workflow.verification.output, "AGENTIC OS");

const processResult = await post("/api/processes", {
  kind: "workflow.run",
  agent: "kernel",
  payload: { workflow: "smoke-shout", input: " golden path " },
});
await new Promise((resolve) => setTimeout(resolve, 120));
const processRow = await get(`/api/processes/${processResult.process.id}`);
assert.equal(processRow.process.status, "completed");
assert.equal(processRow.process.result.output, "GOLDEN PATH");

const transmutation = await post("/api/transmuter/transmute", {
  source: "let x = 2\nfn add(a,b) = a + b\nadd(x, 3)",
  targets: ["eval", "js", "python", "c", "wat", "modelfile", "natural"],
});
assert.equal(transmutation.transmutation.verification.summary.pass, true);
assert.equal((await get("/api/ledger/verify")).verification.ok, true);

console.log(JSON.stringify({
  ok: true,
  port,
  agents: boot.counts.agents,
  components: boot.counts.artifacts,
  workflow: workflow.workflow.name,
  process: processRow.process.id,
  transmutation: transmutation.transmutation.verification.summary,
  ledger: (await get("/api/ledger/verify")).verification,
}, null, 2));

server.close();
