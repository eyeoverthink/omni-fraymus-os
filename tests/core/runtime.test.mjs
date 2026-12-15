import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-runtime-test-"));

const { callApproved } = await import("./helpers/approve.mjs");
const { callTool } = await import("../../core/kernel.mjs");
await import("../../core/tools.mjs");

test("kernel boots agents, components, and a verified signed ledger", async () => {
  const boot = (await callTool("os_boot", {})).result;
  assert.equal(boot.counts.agents, 10);
  assert.ok(boot.counts.artifacts >= 5);
  assert.equal(boot.ledger.ok, true);
  assert.ok(boot.ledger.count > 0);
});

test("memory persists metadata and refuses credential-like content", async () => {
  const written = (await callTool("memory_write", {
    agent: "baremetal-guide",
    kind: "test",
    content: "Evidence-first intake completed.",
    metadata: { lane: "support", confidence: "observed" },
  })).result;
  assert.equal(written.metadata.lane, "support");
  const found = (await callTool("memory_search", { query: "Evidence-first", agent: "baremetal-guide" })).result;
  assert.equal(found[0].metadata.confidence, "observed");
  await assert.rejects(
    callTool("memory_write", { content: "api_key = sk-testsecretvalue" }),
    /credentials/,
  );
});

test("registry artifacts are hash and signature verifiable", async () => {
  const artifact = (await callTool("artifact_register", {
    kind: "test-artifact",
    name: "registry-smoke",
    version: "1.0.0",
    manifest: { schema: "test/1", value: 42 },
  })).result;
  const verification = (await callTool("artifact_verify", { name: artifact.name, version: artifact.version })).result;
  assert.equal(verification.ok, true);
  assert.equal(verification.hashOk, true);
  assert.equal(verification.signatureOk, true);
});

test("composer validates typed sockets strictly and runs a persistent workflow", async () => {
  await assert.rejects(
    callTool("workflow_register", {
      name: "bad-sockets",
      chain: ["number.parse", "text.uppercase"],
      sampleInput: "2",
    }),
    /Socket mismatch/,
  );
  const workflow = (await callTool("workflow_register", {
    name: "runtime-shout",
    chain: ["text.trim", "text.uppercase"],
    sampleInput: "  hello  ",
  })).result;
  assert.equal(workflow.verification.output, "HELLO");
  const run = (await callTool("workflow_run", { workflow: "runtime-shout", input: " os " })).result;
  assert.equal(run.output, "OS");
});

test("scheduler completes workflow.run processes durably", async () => {
  const submitted = (await callTool("process_submit", {
    kind: "workflow.run",
    agent: "kernel",
    payload: { workflow: "runtime-shout", input: " done " },
  })).result;
  assert.equal(submitted.status, "queued");
  const finished = (await callTool("process_wait", { id: submitted.id, timeoutMs: 5000 })).result;
  assert.equal(finished.status, "completed");
  assert.equal(finished.result.output, "DONE");
});

test("support intake is deterministic and does not claim diagnosis", async () => {
  const submitted = (await callTool("process_submit", {
    kind: "support-diagnosis",
    payload: "machine will not boot",
  })).result;
  const finished = (await callTool("process_wait", { id: submitted.id, timeoutMs: 5000 })).result;
  assert.equal(finished.status, "completed");
  assert.match(finished.result.inference[0], /not diagnosis/);
});


test("capability bus denies preset tools outside an agent lane and audits the denial", async () => {
  await assert.rejects(
    callTool("memory_write", { content: "outside lane" }, { actor: "exec-cto" }),
    /lacks capability/,
  );
  const entries = (await callTool("ledger_list", { kind: "tool.denied", limit: 5 })).result;
  assert.ok(entries.some((entry) => entry.actor === "exec-cto" && entry.payload.tool === "memory_write"));
});


test("privacy membrane classifies public, private, and sealed content", async () => {
  assert.equal((await callTool("privacy_classify", { value: "release notes" })).result.classification, "public");
  assert.equal((await callTool("privacy_classify", { value: "contact person@example.com" })).result.classification, "private");
  assert.equal((await callTool("privacy_classify", { value: "sk-1234567890abcdefghijklmnop" })).result.classification, "sealed");
});

test("outbox requires operator approval, refuses self-approval, and queues without sending", async () => {
  const request = (await callTool("approval_request", {
    action: "tool.outbox_enqueue",
    actor: "outreach-agent",
    payload: { channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft" },
  }, { actor: "outreach-agent" })).result;
  await assert.rejects(
    callApproved(callTool, "outbox_enqueue", { channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft", approvalId: request.id }, { actor: "outreach-agent" }),
    /Approval is pending/,
  );
  await assert.rejects(
    callTool("approval_decide", { id: request.id, actor: "outreach-agent", decision: "approved" }, { actor: "outreach-agent" }),
    /lacks capability|Only the operator|own high-stakes/,
  );
  (await callTool("approval_decide", { id: request.id, actor: "operator", decision: "approved", reason: "test approval" }, { actor: "operator" })).result;
  const queued = (await callApproved(callTool, "outbox_enqueue", {
    channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft", approvalId: request.id,
  }, { actor: "outreach-agent" })).result;
  assert.equal(queued.status, "queued-no-transport");
  assert.equal(queued.actor, "outreach-agent");
  assert.equal(queued.privacy, "private");
  assert.equal(queued.transport, "not-configured");

  // the writ law, converged: single use means single use — the same approval
  // cannot send twice, not even the identical message
  await assert.rejects(
    callApproved(callTool, "outbox_enqueue", { channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft", approvalId: request.id }, { actor: "outreach-agent" }),
    /already spent|single use/,
  );

  // exact-args binding: a fresh approval for one message covers no other
  const req2 = (await callTool("approval_request", {
    action: "tool.outbox_enqueue",
    actor: "outreach-agent",
    payload: { channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft" },
  }, { actor: "outreach-agent" })).result;
  (await callTool("approval_decide", { id: req2.id, actor: "operator", decision: "approved" }, { actor: "operator" })).result;
  await assert.rejects(
    callApproved(callTool, "outbox_enqueue", { channel: "email", recipient: "person@example.com", subject: "Hello", body: "TAMPERED body the operator never saw", approvalId: req2.id }, { actor: "outreach-agent" }),
    /arguments differ/,
  );
  // and the exact approved message still passes — binding is precise, not blanket
  const queued2 = (await callApproved(callTool, "outbox_enqueue", {
    channel: "email", recipient: "person@example.com", subject: "Hello", body: "Draft", approvalId: req2.id,
  }, { actor: "outreach-agent" })).result;
  assert.equal(queued2.status, "queued-no-transport");
});


test("actor identity is fail-closed and cannot be spoofed across memory or processes", async () => {
  await assert.rejects(
    callTool("os_status", {}, { actor: "unknown-agent" }),
    /lacks capability/,
  );
  await assert.rejects(
    callApproved(callTool, "process_submit", { kind: "custom", agent: "exec-cio", payload: "spoof" }, { actor: "outreach-agent" }),
    /cannot act as/,
  );
  const memory = (await callApproved(callTool, "memory_write", { content: "bound actor memory" }, { actor: "outreach-agent" })).result;
  assert.equal(memory.agent, "outreach-agent");
  const processRow = (await callApproved(callTool, "process_submit", { kind: "custom", payload: "bound actor process" }, { actor: "outreach-agent" })).result;
  assert.equal(processRow.agent, "outreach-agent");
  await assert.rejects(
    callApproved(callTool, "process_submit", { kind: "workflow.run", payload: { workflow: "runtime-shout", input: "x" } }, { actor: "outreach-agent" }),
    /lacks capability for workflow.run/,
  );
});


test("portable agent cards export, import, register, and verify as signed artifacts", async () => {
  const exported = (await callTool("agent_card_export", { id: "baremetal-guide", version: "1.0.0" })).result;
  assert.equal(exported.card.schema, "agentic-os.agent-card/1");
  assert.equal(exported.card.id, "baremetal-guide");
  assert.ok(exported.hash);
  const copy = structuredClone(exported.card);
  copy.id = "imported-guide";
  copy.description = "Imported portable card copy used for regression verification.";
  const imported = (await callTool("agent_card_import", { card: copy }, { actor: "operator" })).result;
  assert.equal(imported.agent.id, "imported-guide");
  assert.equal(imported.agent.status, "imported-agent-card");
  assert.equal(imported.verification.ok, true);
  assert.equal(imported.artifact.actor, "operator");
  const again = (await callTool("agent_card_import", { card: copy }, { actor: "operator" })).result;
  assert.equal(again.artifact.id, imported.artifact.id);
  await assert.rejects(callTool("agent_card_import", { card: { schema: "wrong", id: "bad" } }), /Invalid agent card schema/);
});


test("evidence phases are signed immutable runtime artifacts", async () => {
  const captured = (await callTool("evidence_capture", {
    phase: "actor-boundary-test",
    title: "Actor identity regression evidence",
    claims: ["Actor identity is fail-closed for unknown agents."],
    measurements: { testsPassed: true, rawNvme: false },
  }, { actor: "operator" })).result;
  assert.equal(captured.evidence.schema, "agentic-os.evidence-phase/1");
  assert.equal(captured.evidence.actor, "operator");
  assert.equal(captured.evidence.runtime.ledger.ok, true);
  assert.equal(captured.artifact.kind, "evidence-phase");
  assert.equal(captured.verification.ok, true);
  const verified = (await callTool("evidence_verify", { phase: "actor-boundary-test" })).result;
  assert.equal(verified.ok, true);
  await assert.rejects(callTool("evidence_capture", {
    phase: "secret-test",
    title: "Secret rejection",
    measurements: { token: "api_key=abcdefghijklmnopqrstuvwxyz" },
  }), /appears to contain credentials/);
});

test("typed syscall validation rejects malformed writes before execution", async () => {
  await assert.rejects(callTool("process_submit", { kind: "not-a-kind" }), /input\.kind/);
  await assert.rejects(callTool("missing_tool", {}), /Unknown OS tool/);
});
