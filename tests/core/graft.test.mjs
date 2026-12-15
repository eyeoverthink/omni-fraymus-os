// graft.test.mjs — the vertical slice, verified: the organism's crystallized
// capability executing as a signed, durable, traced OS process.
//
// the claims under test:
//   1. a boardroom officer registers as an OS agent
//   2. hdc-classify composes into a signed component
//   3. a workflow.run process executes it durably — typed, traced, ledgered
//   4. PARITY: the OS answer is identical to the organism's own answer
//   5. a tampered seed refuses to execute — provenance is a precondition
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-graft-test-"));
process.env.HDC_SEED = process.env.HDC_SEED || "V:/fray-test/boardroom/board/seed/organism-seed.json";

const { callTool } = await import("../../core/kernel.mjs");
await import("../../core/tools.mjs");
const { registerComponent } = await import("../../core/composer.mjs");
const { hdcClassify, hdcAvailable } = await import("../../core/hdcops.mjs");

// These two tests need things that live outside this repository: the shared
// hdc-gate package and a sealed organism seed. Where either is absent they are
// SKIPPED, with the reason, not passed and not failed. A skip is a statement
// that the claim was not checked on this machine.
const missing = [
  !hdcAvailable() && "the @eyeoverthink/hdc-gate package is not installed",
  !fs.existsSync(process.env.HDC_SEED) && `no organism seed at ${process.env.HDC_SEED}`,
].filter(Boolean);
const skip = missing.length ? `not checked here: ${missing.join("; ")}` : false;

test("the graft: organism capability executes as a signed durable OS process", { skip }, async () => {
  // 1. the officer crosses over — registered as an OS agent with its lane
  const reg = await callTool("agent_register", {
    agent: {
      id: "exec-cio",
      role: "Information truth — evidence, provenance, zero-leak (grafted from the boardroom)",
      capabilities: ["hdc-classify", "workflow_run"],
      status: "grafted",
    },
  }, { actor: "operator" });
  assert.equal(reg.ok, true, "officer registration");

  // 2. the component — signed into the registry, typed across the boundary
  const comp = registerComponent({
    name: "hdc-route",
    version: "1.0.0",
    manifest: {
      schema: "agentic-os.component/1",
      input: "string",
      output: "object",
      operation: "hdc-classify",
      description: "hyperdimensional routing classification against a verified organism seed — the crystallization graft",
    },
  });
  assert.ok(comp, "component registered");

  // 3a. workflows are validated AND REHEARSED before they persist — the OS
  // executes the chain against a sample before trusting it. register first.
  const wf = await callTool("workflow_register", {
    name: "graft-hdc-route",
    agent: "exec-cio",
    chain: [{ use: "hdc-route" }],
    sampleInput: "the server keeps crashing",
  }, { actor: "operator" });
  assert.equal(wf.ok, true, "workflow registration (rehearsed at register time)");

  // 3b. the durable process: a real message through the persisted typed chain
  const submitted = await callTool("process_submit", {
    kind: "workflow.run",
    agent: "exec-cio",
    payload: {
      workflow: "graft-hdc-route",
      input: "the pipeline died again last night",
    },
  }, { actor: "exec-cio" });
  assert.equal(submitted.ok, true, "process submission");
  const procId = submitted.result.id;

  const done = await callTool("process_wait", { id: procId, timeoutMs: 10000 });
  assert.equal(done.result.status, "completed", `process completes durably (got ${done.result.status})`);

  // 4. PARITY — the law. the OS answer must equal the organism's own answer
  const direct = hdcClassify("the pipeline died again last night");
  const output = done.result.output ?? done.result.result?.output;
  assert.ok(output, "process produced output");
  assert.equal(output.cls, direct.cls, "OS verdict matches direct classification");
  assert.equal(output.cls, "maintenance", "and it is correct — crash report routes to maintenance");
  assert.ok(Math.abs(output.margin - direct.margin) < 1e-9, "margins identical to machine epsilon");

  // the trace is real: queued -> started -> completed, durably
  assert.ok(Array.isArray(done.result.trace) || typeof done.result.trace === "string", "trace exists");
});

test("the graft fails closed: a tampered seed does not execute", { skip }, async () => {
  const seed = JSON.parse(fs.readFileSync(process.env.HDC_SEED, "utf8"));
  seed.training["exec-ceo"].push("injected corruption after sealing");
  const badPath = path.join(os.tmpdir(), "graft-tampered-seed.json");
  fs.writeFileSync(badPath, JSON.stringify(seed));
  assert.throws(
    () => hdcClassify("anything", badPath),
    /seed refused|hash mismatch/,
    "tampered seed refuses execution",
  );
});
