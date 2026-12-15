// Anthropic engine: POST /v1/messages with streaming.

import { sse, postJson, parseArgs } from "./engine.mjs";

function toAnthropic(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
      const last = out.at(-1);
      // consecutive tool results go into one user message
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) last.content.push(block);
      else out.push({ role: "user", content: [block] });
      continue;
    }
    if (m.role === "assistant") {
      const content = [];
      if (m.content) content.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args ?? {} });
      out.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "" }] });
      continue;
    }
    const content = [];
    for (const b64 of m.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } });
    content.push({ type: "text", text: m.content ?? "" });
    out.push({ role: "user", content });
  }
  return out;
}

export function anthropicEngine({ baseUrl = "https://api.anthropic.com", apiKey, model, maxTokens = 4096, temperature, timeoutMs = 300_000, version = "2023-06-01" } = {}) {
  if (!model) throw new Error("anthropicEngine needs a model");
  if (!apiKey) throw new Error("anthropicEngine needs an API key");
  const base = baseUrl.replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": version };
  return {
    kind: "anthropic",
    model,
    async identify() {
      return { model, digest: null };
    },
    async *turn({ system, messages, tools = [], signal }) {
      const body = { model, max_tokens: maxTokens, stream: true, messages: toAnthropic(messages) };
      if (system) body.system = system;
      if (temperature !== undefined) body.temperature = temperature;
      if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
      let res;
      try { res = await postJson(`${base}/v1/messages`, body, { headers, signal, timeoutMs }); }
      catch (error) { yield { type: "done", stop: "error", error }; return; }
      const blocks = new Map(); // index -> { type, id, name, json }
      let stop = "end";
      let inputTokens = 0;
      let outputTokens = 0;
      for await (const { event, data } of sse(res)) {
        let part;
        try { part = JSON.parse(data); } catch { continue; }
        if (event === "error" || part.type === "error") { yield { type: "done", stop: "error", error: new Error(part.error?.message ?? "stream error") }; return; }
        if (part.type === "message_start") inputTokens = part.message?.usage?.input_tokens ?? 0;
        if (part.type === "content_block_start") blocks.set(part.index, { type: part.content_block.type, id: part.content_block.id, name: part.content_block.name, json: "" });
        if (part.type === "content_block_delta") {
          if (part.delta.type === "text_delta") yield { type: "text", text: part.delta.text };
          if (part.delta.type === "input_json_delta") { const b = blocks.get(part.index); if (b) b.json += part.delta.partial_json; }
        }
        if (part.type === "message_delta") {
          outputTokens = part.usage?.output_tokens ?? outputTokens;
          const r = part.delta?.stop_reason;
          stop = r === "tool_use" ? "tool_calls" : r === "max_tokens" ? "length" : "end";
        }
      }
      for (const [, b] of [...blocks.entries()].sort((a, c) => a[0] - c[0]))
        if (b.type === "tool_use") yield { type: "tool_call", id: b.id, name: b.name, args: parseArgs(b.json) };
      yield { type: "usage", inputTokens, outputTokens };
      yield { type: "done", stop };
    },
  };
}
