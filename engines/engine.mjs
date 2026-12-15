// The engine interface.
//
// An engine takes one model call (system prompt, messages, the tools on offer)
// and yields events. It never runs a tool: when the model asks for one, the
// engine yields a `tool_call` event and stops; the agent runtime runs the tool
// through the gate and calls the engine again with the result.
//
// Messages, in the shape every engine accepts:
//   { role: "user",      content: string, images?: [base64] }
//   { role: "assistant", content: string, toolCalls?: [{ id, name, args }] }
//   { role: "tool",      toolCallId: string, name: string, content: string }
//
// Tools: [{ name, description, inputSchema }] (JSON Schema).
//
// Events:
//   { type: "text", text }                      a piece of the reply
//   { type: "tool_call", id, name, args }       one requested call (args is an object)
//   { type: "usage", inputTokens, outputTokens }
//   { type: "done", stop: "end" | "tool_calls" | "length" | "error", error? }

/** Read newline-delimited JSON from a fetch Response body. */
export async function* ndjson(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer.trim());
}

/** Read server-sent events from a fetch Response body: yields { event, data }. */
export async function* sse(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data = [];
  const flush = function* () {
    if (data.length) yield { event, data: data.join("\n") };
    event = "message"; data = [];
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (raw === "") { yield* flush(); continue; }
      if (raw.startsWith(":")) continue;
      const colon = raw.indexOf(":");
      const field = colon < 0 ? raw : raw.slice(0, colon);
      const value = colon < 0 ? "" : raw.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
  }
  yield* flush();
}

/** POST JSON with a timeout and a readable error. */
export async function postJson(url, body, { headers = {}, signal, timeoutMs = 120_000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`${url} answered ${res.status}: ${text.slice(0, 500)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return res;
}

/** Parse tool arguments that arrive as a JSON string; never throws. */
export function parseArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : { value: v }; }
  catch { return { _unparsed: raw }; }
}

/**
 * Classify a provider error for account failover:
 *   quota      out of usage; move to another account and record a reset time
 *   auth       signed out or a bad key; move to another account
 *   transient  rate limit, overload, server error; retry, never fail over
 *   fatal      anything else
 */
export function classifyError(err) {
  const status = err?.status ?? 0;
  const text = `${err?.message ?? ""} ${err?.body ?? ""}`.toLowerCase();
  if (status === 401 || status === 403 || /invalid api key|unauthori[sz]ed|authentication/.test(text)) return "auth";
  if (/insufficient_quota|quota|credit balance|billing|usage limit|out of usage|exceeded your current/.test(text)) return "quota";
  if (status === 429 || status === 408 || status >= 500 || /overloaded|timeout|econnreset|econnrefused|fetch failed/.test(text)) return "transient";
  return "fatal";
}
