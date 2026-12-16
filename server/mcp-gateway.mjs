#!/usr/bin/env node
// The stdio MCP gateway (npm run mcp): lets an outside MCP client act as ONE
// registered agent.
//
//   node server/mcp-gateway.mjs --actor <agent-id>
//
// It never acts as the owner. It refuses to start without --actor, or with
// --actor operator or kernel, or for an agent that is not registered. Whatever
// the client sends (params._meta.actor included) every call is made with
// callTool(..., { actor: <that agent> }), so the gate decides it. Only the
// tools the agent holds are offered or accepted, and never the approval tools
// or the tools that register agents: deciding an approval is the owner's act,
// in person, in the web app. An approval the owner gave is presented the same
// way as on the HTTP /mcp: the same call again with params._meta.approvalId.

import readline from "node:readline";

const USAGE = "Usage: node server/mcp-gateway.mjs --actor <agent-id>   (a registered agent; never operator or kernel)";
const NEVER_OFFERED = new Set(["approval_decide", "approval_request", "agent_register", "agent_card_import"]);
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;

function refuse(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

const flag = process.argv.indexOf("--actor");
const actor = flag >= 0 ? process.argv[flag + 1] : undefined;
if (actor === undefined || actor.startsWith("--")) refuse("The MCP gateway needs --actor <agent-id>: it acts as one registered agent, never as the owner.");
if (!ID.test(actor)) refuse(`Invalid agent id ${JSON.stringify(actor)}.`);
if (actor === "operator" || actor === "kernel") refuse(`The MCP gateway cannot act as ${actor}: it acts only as an agent, whose calls pass the owner's gate. The owner uses the web app.`);

await import("../core/tools.mjs");
const { bootKernel } = await import("../core/boot.mjs");
const { callTool, listTools, actorCan } = await import("../core/kernel.mjs");
const { getAgent } = await import("../core/agents.mjs");

bootKernel();
// the same tools the server offers: the library, knowledge, sandbox and routine tools
{
  const { registerOmniTools } = await import("../tools/register.mjs");
  registerOmniTools();
  const { registerRoutineTools } = await import("../routines/index.mjs");
  registerRoutineTools();
}
if (!getAgent(actor)) refuse(`${actor} is not a registered agent.`);

const serverInfo = { name: "agentic-os", version: "0.1.0" };

/** A tool this gateway offers: held by the agent, and not an approval or registration tool. */
const offered = (name) => !NEVER_OFFERED.has(name) && actorCan(actor, name);

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function toolResult(id, value, isError = false) {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError } });
}

function advertisedTools() {
  return listTools().filter((tool) => offered(tool.name)).map((tool) => ({
    name: tool.name,
    description: `${tool.description} Effect: ${tool.effect}.${tool.floor ? ` Always asks the owner (${tool.floor}).` : ""}`,
    inputSchema: tool.inputSchema,
    annotations: { readOnlyHint: tool.effect === "read", destructiveHint: false, idempotentHint: tool.effect === "idempotent", openWorldHint: tool.effect === "external" },
  }));
}

async function handle(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return rpcError(null, -32600, "Invalid request");
  const { id, method, params } = message;
  if (typeof method !== "string") return rpcError(id, -32600, "Invalid request");
  if (method.startsWith("notifications/")) return;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions: `Every call acts as agent ${actor} and passes the owner's gate. A call that needs the owner's approval returns isError with code tool/approval-required and an approvalId; after the owner approves it in the web app, send the same call again with params._meta.approvalId. Approvals cannot be requested or decided here.`,
      },
    });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: advertisedTools() } });
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== "string") return rpcError(id, -32602, "tools/call requires a string name");
    if (NEVER_OFFERED.has(name)) return rpcError(id, -32601, `${name} is not offered by the MCP gateway: only the owner decides approvals and registers agents`);
    if (!offered(name)) return rpcError(id, -32601, `${name} is not offered: agent ${actor} does not hold it`);
    // params._meta.actor is never read: the actor is fixed at start
    const approvalId = typeof params?._meta?.approvalId === "string" ? params._meta.approvalId : undefined;
    try {
      toolResult(id, await callTool(name, args, { actor, ...(approvalId ? { approvalId } : {}) }));
    } catch (error) {
      toolResult(id, {
        ok: false,
        error: { code: error.code || "tool/execution-failed", message: String(error.message || error), path: error.path, tool: name, ...(error.approvalId ? { approvalId: error.approvalId } : {}) },
      }, true);
    }
    return;
  }
  if (id !== undefined) rpcError(id, -32601, `Method not implemented: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return rpcError(null, -32700, "Parse error"); }
  try { await handle(message); }
  catch (error) { if (message?.id !== undefined) rpcError(message.id, -32603, String(error.message || error)); }
});
