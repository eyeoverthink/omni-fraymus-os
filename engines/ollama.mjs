// Ollama engine: POST /api/chat with streaming, tools in Ollama's format.
// Model pinning: `identify()` returns the model's digest from /api/tags, so a
// job can record it and refuse to continue on a different model.

import { ndjson, postJson } from "./engine.mjs";

function toOllama(messages) {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", content: m.content, tool_name: m.name };
    if (m.role === "assistant" && m.toolCalls?.length)
      return { role: "assistant", content: m.content ?? "", tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) };
    const out = { role: m.role, content: m.content ?? "" };
    if (m.images?.length) out.images = m.images;
    return out;
  });
}

export function ollamaEngine({ baseUrl = "http://127.0.0.1:11434", model, options = {}, keepAlive, timeoutMs = 300_000 } = {}) {
  if (!model) throw new Error("ollamaEngine needs a model");
  const base = baseUrl.replace(/\/+$/, "");
  return {
    kind: "ollama",
    model,
    async identify() {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${base}/api/tags answered ${res.status}`);
      const { models = [] } = await res.json();
      const found = models.find((m) => m.name === model || m.model === model || m.name === `${model}:latest`);
      if (!found) throw new Error(`model ${model} is not on ${base}`);
      return { model: found.name, digest: found.digest ?? null, sizeBytes: found.size ?? null };
    },
    async *turn({ system, messages, tools = [], signal }) {
      const body = {
        model,
        stream: true,
        messages: [...(system ? [{ role: "system", content: system }] : []), ...toOllama(messages)],
        options,
      };
      if (keepAlive !== undefined) body.keep_alive = keepAlive;
      if (tools.length) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      let res;
      try { res = await postJson(`${base}/api/chat`, body, { signal, timeoutMs }); }
      catch (error) { yield { type: "done", stop: "error", error }; return; }
      let calls = 0;
      let n = 0;
      for await (const part of ndjson(res)) {
        if (part.error) { yield { type: "done", stop: "error", error: new Error(part.error) }; return; }
        const msg = part.message ?? {};
        if (msg.content) yield { type: "text", text: msg.content };
        for (const c of msg.tool_calls ?? []) {
          calls++;
          yield { type: "tool_call", id: `call_${++n}`, name: c.function?.name, args: c.function?.arguments ?? {} };
        }
        if (part.done) {
          yield { type: "usage", inputTokens: part.prompt_eval_count ?? 0, outputTokens: part.eval_count ?? 0 };
          yield { type: "done", stop: calls ? "tool_calls" : part.done_reason === "length" ? "length" : "end" };
          return;
        }
      }
      yield { type: "done", stop: "error", error: new Error("stream ended before done") };
    },
  };
}
