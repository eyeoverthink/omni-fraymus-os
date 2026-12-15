// A scripted engine: plays back a fixed list of replies. Used by tests and by
// the offline demo, so the agent runtime can be exercised with no model.
//
// Each step is either a string (a text reply) or { text?, toolCalls: [{ name, args }] }.
// A function step receives the messages so far and returns a step.

export function scriptedEngine(steps, { model = "scripted" } = {}) {
  const queue = steps.slice();
  const seen = [];
  let n = 0;
  return {
    kind: "scripted",
    model,
    seen,
    async identify() { return { model, digest: "scripted" }; },
    async *turn({ messages, tools = [] }) {
      seen.push({ messages: structuredClone(messages), tools: tools.map((t) => t.name) });
      let step = queue.shift();
      if (typeof step === "function") step = step(messages, tools);
      if (step === undefined) { yield { type: "text", text: "(the script has no more replies)" }; yield { type: "done", stop: "end" }; return; }
      if (typeof step === "string") step = { text: step };
      if (step.text) yield { type: "text", text: step.text };
      for (const c of step.toolCalls ?? []) yield { type: "tool_call", id: `call_${++n}`, name: c.name, args: c.args ?? {} };
      yield { type: "usage", inputTokens: 0, outputTokens: 0 };
      yield { type: "done", stop: step.toolCalls?.length ? "tool_calls" : "end" };
    },
  };
}
