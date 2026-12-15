import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "../core/tools.mjs";
import { callTool, listTools } from "../core/kernel.mjs";
import { bootKernel } from "../core/boot.mjs";

const DEFAULT_PORT = 4399;
const MAX_BODY = 1024 * 1024;
const publicRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ui");
const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".ico", "image/x-icon"],
]);

function staticFileFor(pathname) {
  let clean;
  try {
    clean = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (clean === "/") clean = "/index.html";
  const candidate = path.resolve(publicRoot, `.${clean}`);
  const relative = path.relative(publicRoot, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return candidate;
}

async function serveStatic(request, response, pathname) {
  const file = staticFileFor(pathname);
  if (!file) {
    sendJson(response, 403, { ok: false, error: { code: "http/path-refused", message: "Static path refused" } });
    return true;
  }
  try {
    const data = await fs.readFile(file);
    response.writeHead(200, {
      "content-type": mimeTypes.get(path.extname(file).toLowerCase()) || "application/octet-stream",
      "content-length": data.length,
      "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    });
    if ((request.method || "GET") !== "HEAD") response.end(data);
    else response.end();
  } catch (error) {
    if (error.code === "ENOENT") sendJson(response, 404, { ok: false, error: { code: "http/not-found", message: "Static asset not found" } });
    else throw error;
  }
  return true;
}

function sendJson(response, status, body, headers = {}) {
  const text = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  response.end(text);
}

function errorBody(error) {
  return {
    ok: false,
    error: {
      code: error.code || "server/error",
      message: String(error.message || error),
      path: error.path,
      tool: error.tool,
    },
  };
}

function statusFor(error) {
  // another system holds this home's write lock, or the log has no room: try again later
  if (error.code === "HOME_BUSY" || /database is locked/i.test(String(error.message))) return 503;
  if (error.code === "LOG_FULL") return 507;
  if (error.code === "tool/not-found" || /Unknown .*not found/i.test(String(error.message))) return 404;
  if (error.code === "tool/invalid-input" || error.schemaKind) return 400;
  if (/already registered|cannot|unsupported|required|invalid/i.test(String(error.message))) return 400;
  return 500;
}

async function readBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(Error("Request body exceeds 1 MB"), { code: "http/body-too-large" });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw Error("JSON object body required");
    return body;
  } catch (error) {
    throw Object.assign(Error(`Invalid JSON body: ${error.message}`), { code: "http/invalid-json" });
  }
}

function hostAllowed(request) {
  const rawHost = String(request.headers.host || "").toLowerCase();
  const host = rawHost.startsWith("[") ? rawHost.slice(0, rawHost.indexOf("]") + 1) : rawHost.split(":")[0];
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
}

function mutationAllowed(request) {
  return request.headers["x-agentic-os"] === "1";
}

function queryObject(url) {
  const out = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (["limit", "before", "timeoutMs", "priority", "slot", "offset", "pages"].includes(key)) out[key] = Number(value);
    else if (["architecture"].includes(key)) out[key] = value === "true" || value === "1";
    else if (value !== "") out[key] = value;
  }
  return out;
}

async function tool(name, input, context) {
  const result = await callTool(name, input, context);
  return result.result;
}

async function route(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method || "GET";
  const query = queryObject(url);
  const context = { actor: request.headers["x-agentic-actor"] || "operator" };

  if (!hostAllowed(request)) {
    sendJson(response, 403, { ok: false, error: { code: "http/host-refused", message: "Only loopback Host values are accepted" } });
    return;
  }
  if (!["GET", "HEAD"].includes(method) && !mutationAllowed(request)) {
    sendJson(response, 403, { ok: false, error: { code: "http/mutation-header-required", message: "Mutations require x-agentic-os: 1" } });
    return;
  }

  if (method === "GET" && path === "/health") return sendJson(response, 200, { ok: true });
  if (["GET", "HEAD"].includes(method) && !path.startsWith("/api/") && path !== "/health")
    return serveStatic(request, response, path);

  let body;
  if (!["GET", "HEAD"].includes(method)) body = await readBody(request);

  if (method === "GET" && path === "/api/boot") return sendJson(response, 200, { ok: true, ...(await tool("os_boot", {}, context)) });
  if (method === "GET" && path === "/api/status") return sendJson(response, 200, { ok: true, status: await tool("os_status", {}, context) });
  if (method === "GET" && path === "/api/architecture") return sendJson(response, 200, { ok: true, architecture: await tool("os_status", { architecture: true }, context) });
  if (method === "GET" && path === "/api/tools") return sendJson(response, 200, { ok: true, tools: listTools() });

  const directTool = path.match(/^\/api\/tools\/([a-z][a-z0-9_]{1,63})$/);
  if (directTool && method === "POST") return sendJson(response, 200, await callTool(directTool[1], body.input ?? body, context));

  if (path === "/api/agents") {
    if (method === "GET") return sendJson(response, 200, { ok: true, agents: await tool("agent_list", query, context) });
    if (method === "POST") return sendJson(response, 201, { ok: true, agent: await tool("agent_register", body.agent ? body : { agent: body }, context) });
  }

  if (path === "/api/processes") {
    if (method === "GET") return sendJson(response, 200, { ok: true, processes: await tool("process_list", query, context) });
    if (method === "POST") return sendJson(response, 202, { ok: true, process: await tool("process_submit", body, context) });
  }
  const processMatch = path.match(/^\/api\/processes\/([^/]+)(\/cancel)?$/);
  if (processMatch) {
    if (method === "GET" && !processMatch[2]) return sendJson(response, 200, { ok: true, process: await tool("process_list", { id: processMatch[1] }, context) });
    if (method === "POST" && processMatch[2]) return sendJson(response, 200, { ok: true, process: await tool("process_cancel", { id: processMatch[1], actor: body.actor }, context) });
  }

  if (path === "/api/registry") {
    if (method === "GET") return sendJson(response, 200, { ok: true, artifacts: await tool("artifact_list", query, context) });
    if (method === "POST") return sendJson(response, 201, { ok: true, artifact: await tool("artifact_register", body, context) });
  }
  if (method === "GET" && path === "/api/registry/verify")
    return sendJson(response, 200, { ok: true, verification: await tool("artifact_verify", query, context) });

  if (path === "/api/memory") {
    if (method === "GET") return sendJson(response, 200, { ok: true, memory: await tool("memory_search", query, context) });
    if (method === "POST") return sendJson(response, 201, { ok: true, memory: await tool("memory_write", body, context) });
  }

  if (path === "/api/components") {
    if (method === "GET") return sendJson(response, 200, { ok: true, components: await tool("component_list", {}, context) });
    if (method === "POST") return sendJson(response, 201, { ok: true, component: await tool("component_register", body, context) });
  }

  if (path === "/api/workflows") {
    if (method === "GET") return sendJson(response, 200, { ok: true, workflows: await tool("workflow_list", query, context) });
    if (method === "POST") return sendJson(response, 201, { ok: true, workflow: await tool("workflow_register", body, context) });
  }
  if (method === "POST" && path === "/api/workflows/run")
    return sendJson(response, 200, { ok: true, run: await tool("workflow_run", body, context) });

  if (method === "POST" && path === "/api/transmuter/transmute")
    return sendJson(response, 200, { ok: true, transmutation: await tool("transmuter_transmute", body, context) });

  if (method === "GET" && path === "/api/nvme")
    return sendJson(response, 200, { ok: true, nvme: await tool("nvme_status", {}, context) });
  if (method === "POST" && path === "/api/nvme/kv")
    return sendJson(response, 201, { ok: true, kv: await tool("nvme_kv_write", body, context) });
  if (method === "GET" && path === "/api/nvme/kv")
    return sendJson(response, 200, { ok: true, kv: await tool("nvme_kv_read", query, context) });
  if (method === "POST" && path === "/api/nvme/prefetch")
    return sendJson(response, 200, { ok: true, prefetch: await tool("nvme_prefetch", body, context) });
  if (method === "POST" && path === "/api/nvme/verify")
    return sendJson(response, 200, { ok: true, verification: await tool("nvme_wal_verify", body, context) });

  if (method === "GET" && path === "/api/ledger/verify")
    return sendJson(response, 200, { ok: true, verification: await tool("ledger_verify", {}, context) });
  if (method === "GET" && path === "/api/ledger")
    return sendJson(response, 200, { ok: true, ledger: await tool("ledger_list", query, context) });

  sendJson(response, 404, { ok: false, error: { code: "http/not-found", message: `No route for ${method} ${path}` } });
}

export function createServer() {
  bootKernel();
  return http.createServer((request, response) => {
    route(request, response).catch((error) => {
      if (!response.headersSent) sendJson(response, statusFor(error), errorBody(error));
      else response.end();
    });
  });
}

export function startServer({ port = Number(process.env.PORT || DEFAULT_PORT), host = "127.0.0.1" } = {}) {
  const server = createServer();
  server.listen(port, host, () => {
    const address = server.address();
    console.log(`agentic-os-v1 listening at http://${host}:${address.port}`);
    console.log("loopback only; mutations require x-agentic-os: 1");
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
