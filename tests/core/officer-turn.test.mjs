// officer-turn migration: an organism officer's turn executes as a durable
// OS process. this test uses a stub boardroom — it proves the lifecycle
// wiring (queued→running→completed, cognition capture, polling, timeouts),
// not the organism's answers. the live end-to-end runs when the boardroom is up.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-officer-test-"));
const { submitProcess, getProcess } = await import("../../core/scheduler.mjs");

function stubBoardroom(behavior) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/api/turn" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body);
          behavior.onTurn?.(parsed);
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ turnId: "abc123", status: "running" }));
        });
        return;
      }
      if (req.url.startsWith("/api/turns/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(behavior.record));
        return;
      }
      res.writeHead(404); res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const waitFor = async (id, want, tries = 50) => {
  for (let i = 0; i < tries; i++) {
    const row = getProcess(id);
    if (row.status === want) return row;
    if (["completed", "failed"].includes(row.status)) return row;
    await new Promise((r) => setTimeout(r, 100));
  }
  return getProcess(id);
};

test("officer turn executes as durable OS process with captured cognition", async () => {
  const received = {};
  const { srv, url } = await stubBoardroom({
    onTurn: (body) => { received.body = body; },
    record: {
      status: "done",
      ok: true,
      reply: "the memory plane is signed, bounded, and content-hashed — no leaks detected",
      ms: 4200,
      cost: 0.0023,
      sessionId: "sess-9",
    },
  });
  try {
    const proc = submitProcess({
      agent: "operator",
      kind: "officer-turn",
      payload: { officer: "exec-cio", prompt: "audit the memory plane", boardroomUrl: url },
    });
    assert.equal(proc.status, "queued");
    const done = await waitFor(proc.id, "completed");
    assert.equal(done.status, "completed", `process failed: ${done.error || "?"}`);
    const result = typeof done.result === "string" ? JSON.parse(done.result) : done.result;
    // the officer got the right orders
    assert.equal(received.body.seat, "exec-cio", "boardroom API contract: seat field");
    assert.equal(received.body.text, "audit the memory plane");
    // the cognition is captured — not just the answer but the operational trace
    assert.equal(result.answer.includes("memory plane"), true);
    assert.equal(result.cognition.cost, 0.0023, "cost evidence captured");
    assert.equal(result.cognition.durationMs, 4200);
    assert.equal(result.cognition.sessionId, "sess-9");
        assert.equal(result.turnId, "abc123");
    // and the trace shows a real lifecycle
    const trace = typeof done.trace === "string" ? JSON.parse(done.trace) : done.trace;
    assert.deepEqual(trace.map((t) => t.event), ["queued", "started", "completed"]);
  } finally {
    srv.close();
  }
});

test("officer-turn enforces loopback and fails closed on boardroom refusal", async () => {
  const evil = submitProcess({ agent: "operator", kind: "officer-turn", payload: { officer: "exec-cio", prompt: "x", boardroomUrl: "http://evil.example.com:4610" } });
  const evilDone = await waitFor(evil.id, "failed");
  assert.equal(evilDone.status, "failed", "non-loopback boardroom must fail closed");
  assert.match(String(evilDone.error), /loopback/);
  const { srv, url } = await stubBoardroom({ record: { status: "done", ok: false, reply: "model offline" } });
  try {
    const proc = submitProcess({
      agent: "operator",
      kind: "officer-turn",
      payload: { officer: "exec-cio", prompt: "x", boardroomUrl: url },
    });
    const done = await waitFor(proc.id, "completed");
    const result = typeof done.result === "string" ? JSON.parse(done.result) : done.result;
    assert.equal(result.status, "failed-at-officer", "officer error surfaces honestly");
  } finally {
    srv.close();
  }
});
