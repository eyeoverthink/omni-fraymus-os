import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ollamaEngine, openaiEngine, anthropicEngine, scriptedEngine, classifyError } from "../../engines/index.mjs";

// A fake provider: `handler(req, body)` writes the response.
async function fakeServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, method: req.method, headers: req.headers, body });
    handler(req, res, body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

async function collect(gen) {
  const events = [];
  for await (const e of gen) events.push(e);
  return events;
}

const TOOLS = [{ name: "library_search", description: "search the library", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }];

test("ollama: streams text, returns tool calls with object arguments, reports usage, identifies the digest", async () => {
  const srv = await fakeServer((req, res) => {
    if (req.url === "/api/tags") { res.end(JSON.stringify({ models: [{ name: "qwen3:8b", digest: "sha256:abc", size: 5 }] })); return; }
    res.write(JSON.stringify({ message: { content: "Let me " } }) + "\n");
    res.write(JSON.stringify({ message: { content: "look.", tool_calls: [{ function: { name: "library_search", arguments: { query: "greenhouse" } } }] } }) + "\n");
    res.end(JSON.stringify({ done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 7 }) + "\n");
  });
  try {
    const e = ollamaEngine({ baseUrl: srv.url, model: "qwen3:8b" });
    assert.deepEqual(await e.identify(), { model: "qwen3:8b", digest: "sha256:abc", sizeBytes: 5 });
    const events = await collect(e.turn({ system: "be brief", messages: [{ role: "user", content: "hi" }], tools: TOOLS }));
    assert.equal(events.filter((x) => x.type === "text").map((x) => x.text).join(""), "Let me look.");
    assert.deepEqual(events.find((x) => x.type === "tool_call"), { type: "tool_call", id: "call_1", name: "library_search", args: { query: "greenhouse" } });
    assert.deepEqual(events.find((x) => x.type === "usage"), { type: "usage", inputTokens: 12, outputTokens: 7 });
    assert.equal(events.at(-1).stop, "tool_calls");
    const sent = srv.requests.find((r) => r.url === "/api/chat").body;
    assert.equal(sent.messages[0].role, "system");
    assert.equal(sent.tools[0].function.name, "library_search");
    // a tool result goes back in Ollama's shape
    await collect(e.turn({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "library_search", args: { query: "x" } }] }, { role: "tool", toolCallId: "call_1", name: "library_search", content: "result" }] }));
    const second = srv.requests.filter((r) => r.url === "/api/chat").at(-1).body;
    assert.deepEqual(second.messages[1].tool_calls, [{ function: { name: "library_search", arguments: { query: "x" } } }]);
    assert.deepEqual(second.messages[2], { role: "tool", content: "result", tool_name: "library_search" });
  } finally { await srv.close(); }
});

test("openai: assembles tool-call arguments split across stream chunks", async () => {
  const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const srv = await fakeServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ choices: [{ delta: { content: "On it." } }] }));
    res.write(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "library_", arguments: "{\"qu" } }] } }] }));
    res.write(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "search", arguments: "ery\":\"maps\"}" } }] } }] }));
    res.write(chunk({ choices: [{ delta: { tool_calls: [{ index: 1, id: "call_b", function: { name: "place_lookup", arguments: "{}" } }] } }] }));
    res.write(chunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
    res.write(chunk({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 9 } }));
    res.end("data: [DONE]\n\n");
  });
  try {
    const e = openaiEngine({ baseUrl: srv.url, apiKey: "k", model: "m" });
    const events = await collect(e.turn({ messages: [{ role: "user", content: "x" }], tools: TOOLS }));
    const calls = events.filter((x) => x.type === "tool_call");
    assert.deepEqual(calls, [
      { type: "tool_call", id: "call_a", name: "library_search", args: { query: "maps" } },
      { type: "tool_call", id: "call_b", name: "place_lookup", args: {} },
    ]);
    assert.equal(events.at(-1).stop, "tool_calls");
    assert.equal(srv.requests[0].headers.authorization, "Bearer k");
  } finally { await srv.close(); }
});

test("anthropic: text, tool_use with streamed JSON input, stop reason and the tool_result shape", async () => {
  const ev = (event, o) => `event: ${event}\ndata: ${JSON.stringify(o)}\n\n`;
  const srv = await fakeServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(ev("message_start", { type: "message_start", message: { usage: { input_tokens: 40 } } }));
    res.write(ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text" } }));
    res.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Searching." } }));
    res.write(ev("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "library_search" } }));
    res.write(ev("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"query\":" } }));
    res.write(ev("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"solar\"}" } }));
    res.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 11 } }));
    res.end(ev("message_stop", { type: "message_stop" }));
  });
  try {
    const e = anthropicEngine({ baseUrl: srv.url, apiKey: "sk", model: "claude-x" });
    const events = await collect(e.turn({
      system: "s",
      messages: [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: [{ id: "t0", name: "x", args: {} }] }, { role: "tool", toolCallId: "t0", name: "x", content: "r0" }, { role: "tool", toolCallId: "t1", name: "x", content: "r1" }],
      tools: TOOLS,
    }));
    assert.deepEqual(events.find((x) => x.type === "tool_call"), { type: "tool_call", id: "toolu_1", name: "library_search", args: { query: "solar" } });
    assert.deepEqual(events.find((x) => x.type === "usage"), { type: "usage", inputTokens: 40, outputTokens: 11 });
    assert.equal(events.at(-1).stop, "tool_calls");
    const sent = srv.requests[0].body;
    assert.equal(sent.system, "s");
    assert.equal(sent.messages.length, 3, "two consecutive tool results share one user message");
    assert.deepEqual(sent.messages[2].content.map((b) => b.tool_use_id), ["t0", "t1"]);
    assert.equal(srv.requests[0].headers["x-api-key"], "sk");
  } finally { await srv.close(); }
});

test("a provider error ends the turn with an error event, not an exception", async () => {
  const srv = await fakeServer((req, res) => { res.writeHead(429); res.end("rate limited"); });
  try {
    const events = await collect(openaiEngine({ baseUrl: srv.url, model: "m" }).turn({ messages: [{ role: "user", content: "x" }] }));
    assert.equal(events.at(-1).stop, "error");
    assert.equal(classifyError(events.at(-1).error), "transient");
  } finally { await srv.close(); }
});

test("errors are classified for failover", () => {
  assert.equal(classifyError({ status: 401, message: "x" }), "auth");
  assert.equal(classifyError({ status: 400, message: "insufficient_quota" }), "quota");
  assert.equal(classifyError({ status: 400, body: "Your credit balance is too low" }), "quota");
  assert.equal(classifyError({ status: 503, message: "overloaded" }), "transient");
  assert.equal(classifyError({ message: "fetch failed" }), "transient");
  assert.equal(classifyError({ status: 400, message: "bad request" }), "fatal");
});

test("the scripted engine plays its steps and records what it was shown", async () => {
  const e = scriptedEngine([{ text: "a", toolCalls: [{ name: "t", args: { x: 1 } }] }, (msgs) => `saw ${msgs.length}`]);
  const one = await collect(e.turn({ messages: [{ role: "user", content: "hi" }], tools: TOOLS }));
  assert.equal(one.at(-1).stop, "tool_calls");
  const two = await collect(e.turn({ messages: [1, 2, 3].map(() => ({ role: "user", content: "." })) }));
  assert.equal(two.find((x) => x.type === "text").text, "saw 3");
  assert.deepEqual(e.seen[0].tools, ["library_search"]);
});
