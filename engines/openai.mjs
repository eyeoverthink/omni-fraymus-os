// OpenAI-compatible engine: POST /v1/chat/completions with streaming. Works
// with OpenAI, LiteLLM, llama-server, vLLM, LM Studio and Ollama's /v1.

import { sse, postJson, parseArgs } from "./engine.mjs";

function toOpenAI(messages) {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    if (m.role === "assistant" && m.toolCalls?.length)
      return { role: "assistant", content: m.content || null, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) };
    if (m.images?.length)
      return { role: m.role, content: [{ type: "text", text: m.content ?? "" }, ...m.images.map((b64) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }))] };
    return { role: m.role, content: m.content ?? "" };
  });
}

export function openaiEngine({ baseUrl = "https://api.openai.com/v1", apiKey, model, temperature, maxTokens, timeoutMs = 300_000, extraHeaders = {} } = {}) {
  if (!model) throw new Error("openaiEngine needs a model");
  const base = baseUrl.replace(/\/+$/, "");
  const headers = { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...extraHeaders };
  return {
    kind: "openai",
    model,
    async identify() {
      const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${base}/models answered ${res.status}`);
      const { data = [] } = await res.json();
      const found = data.find((m) => m.id === model);
      if (!found) throw new Error(`model ${model} is not listed by ${base}`);
      // OpenAI-compatible servers publish no weight digest; record what is known
      return { model: found.id, digest: null, ownedBy: found.owned_by ?? null };
    },
    async *turn({ system, messages, tools = [], signal }) {
      const body = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [...(system ? [{ role: "system", content: system }] : []), ...toOpenAI(messages)],
      };
      if (temperature !== undefined) body.temperature = temperature;
      if (maxTokens) body.max_tokens = maxTokens;
      if (tools.length) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      let res;
      try { res = await postJson(`${base}/chat/completions`, body, { headers, signal, timeoutMs }); }
      catch (error) { yield { type: "done", stop: "error", error }; return; }
      const pending = new Map(); // index -> { id, name, args }
      let finish = null;
      for await (const { data } of sse(res)) {
        if (data === "[DONE]") break;
        let part;
        try { part = JSON.parse(data); } catch { continue; }
        if (part.error) { yield { type: "done", stop: "error", error: new Error(part.error.message ?? String(part.error)) }; return; }
        if (part.usage) yield { type: "usage", inputTokens: part.usage.prompt_tokens ?? 0, outputTokens: part.usage.completion_tokens ?? 0 };
        for (const choice of part.choices ?? []) {
          const d = choice.delta ?? {};
          if (d.content) yield { type: "text", text: d.content };
          for (const tc of d.tool_calls ?? []) {
            const slot = pending.get(tc.index ?? 0) ?? { id: null, name: "", args: "" };
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name += tc.function.name;
            if (tc.function?.arguments) slot.args += tc.function.arguments;
            pending.set(tc.index ?? 0, slot);
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      }
      let n = 0;
      for (const [, c] of [...pending.entries()].sort((a, b) => a[0] - b[0]))
        yield { type: "tool_call", id: c.id ?? `call_${++n}`, name: c.name, args: parseArgs(c.args) };
      yield { type: "done", stop: pending.size ? "tool_calls" : finish === "length" ? "length" : "end" };
    },
  };
}
