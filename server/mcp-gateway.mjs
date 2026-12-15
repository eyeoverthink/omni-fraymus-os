#!/usr/bin/env node
import readline from "node:readline";
import "../core/tools.mjs";
import { bootKernel } from "../core/boot.mjs";
import { callTool, listTools } from "../core/kernel.mjs";

const serverInfo = { name: "agentic-os", version: "0.1.0" };
const actorFlag = process.argv.indexOf("--actor");
const configuredActor = actorFlag >= 0 ? process.argv[actorFlag + 1] : process.env.AGENTIC_OS_ACTOR || "";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

bootKernel();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function rpcError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function toolResult(id, value, isError = false) {
  const text = JSON.stringify(value, null, 2);
  send({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text }],
      structuredContent: value,
      isError,
    },
  });
}

function advertisedTools() {
  return listTools().map((tool) => ({
    name: tool.name,
    description: `${tool.description} Effect: ${tool.effect}.`,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.effect === "read",
      destructiveHint: false,
      idempotentHint: tool.effect === "idempotent",
    },
  }));
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    rpcError(null, -32700, "Parse error");
    return;
  }

  const { id, method, params } = message;
  try {
    if (method === "notifications/initialized" || method === "notifications/cancelled") return;
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: "Local-first agentic OS typed tools. Writes mutate durable OS state; reads do not. Verification statuses distinguish executed evidence from emitted artifacts.",
        },
      });
      return;
    }
    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: advertisedTools() } });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (typeof name !== "string") return rpcError(id, -32602, "tools/call requires a string name");
      try {
        // A gateway launched for a specific agent is locked to that identity. Without
        // a configured actor, stdio remains the local operator trust boundary and
        // the client may explicitly propagate an actor through MCP _meta.
        const actor = configuredActor || params?._meta?.actor || "operator";
        const result = await callTool(name, args, { actor });
        toolResult(id, result);
      } catch (error) {
        toolResult(id, {
          ok: false,
          error: {
            code: error.code || "tool/execution-failed",
            message: String(error.message || error),
            path: error.path,
            tool: name,
          },
        }, true);
      }
      return;
    }
    if (id !== undefined) rpcError(id, -32601, `Method not implemented: ${method}`);
  } catch (error) {
    if (id !== undefined) rpcError(id, -32603, String(error.message || error));
  }
});
