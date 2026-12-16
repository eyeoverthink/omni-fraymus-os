// The HTTP server: owner API, Server-Sent Events, MCP over HTTP for outside
// agents, and the static web UI.
//
// Every route needs the owner's session (a cookie set by a one-time launch
// link) except GET /health and GET /launch. /mcp takes a scoped agent token
// instead, and every call through it acts as that agent and passes the gate.
// Every non-GET request needs an Origin (or Referer) matching the Host.
//
// The owner's routes act as "operator": core tools through callTool, chat and
// jobs through the agent runtime (see docs/INTERFACES.md).

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import "../core/tools.mjs";
import { callTool, listTools, getTool, actorCan } from "../core/kernel.mjs";
import { all, get, kvGet, kvSet, home as coreHome } from "../core/store.mjs";
import { listApprovals, getApproval } from "../core/approvals.mjs";
import { listGrants, addGrant, revokeGrant, describeApproval } from "../core/gate.mjs";
import { recordOwnerVerdict, verdictForJob } from "../core/verdicts.mjs";
import { getAgent, listAgents, registerAgent } from "../core/agents.mjs";
import { certLadder } from "../core/agencygate.mjs";
import { verify as verifyLedger, list as listLedger, reconcileMirror, append as appendLedger } from "../core/ledger.mjs";
import { verifyWal } from "../core/nvme.mjs";
import { effectiveMode, MODES } from "../control/policy.mjs";
import { createAuth, sessionFromRequest, sessionCookie, clearSessionCookie, LAUNCH_TTL_MS } from "./auth.mjs";

export const VERSION = "0.1.0";
export const MAX_BODY = 1024 * 1024;
const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ui");

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".webmanifest", "application/manifest+json"],
]);

// Field names whose values are never returned by the settings route, at any
// depth (an MCP server's headers included). Everything under such a field is
// redacted too.
// Any name that mentions a credential, wherever in the name (X-Api-Token,
// Private-Token, X-Auth-Token), except names that are clearly a count or a
// limit (maxTokens, tokenLimit), which would otherwise be hidden for no reason.
const SECRET_WORD = /authorization|cookie|secret|password|passwd|passphrase|api[-_]?key|^key$|[-_]key$|bearer|private|credential|token/i;
const NOT_SECRET = /^(max|min)|count|limit|budget|usage|length|size/i;
const SECRET_FIELD = { test: (key) => SECRET_WORD.test(key) && !NOT_SECRET.test(key) };
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const LIBRARY_TOOLS = ["library_search", "library_page", "place_lookup", "query_knowledge", "knowledge_ingest"];

// ---------------------------------------------------------------- helpers

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function statusFor(error) {
  if (error.status) return error.status;
  if (error.code === "HOME_BUSY" || /database is locked/i.test(String(error.message))) return 503;
  if (error.code === "LOG_FULL") return 507;
  if (error.code === "runtime/unavailable") return 503;
  if (error.code === "tool/not-found") return 404;
  if (error.code === "tool/capability-denied" || error.code === "tool/refused") return 403;
  if (error.code === "tool/approval-required") return 409;
  if (error.code === "tool/invalid-input" || error.schemaKind) return 400;
  if (/not found|unknown/i.test(String(error.message))) return 404;
  if (/already|cannot|unsupported|required|invalid|must be|only the|is (approved|denied|spent|expired)/i.test(String(error.message))) return 400;
  return 500;
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
  res.end(text);
}

function sendHtml(res, status, title, paragraphs) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title></head><body><main><h1>${esc(title)}</h1>${paragraphs.map((p) => `<p>${esc(p)}</p>`).join("")}</main></body></html>`;
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store" });
  res.end(html);
}

function errorBody(error) {
  return { ok: false, error: { code: error.code || "server/error", message: String(error.message || error), ...(error.tool ? { tool: error.tool } : {}), ...(error.approvalId ? { approvalId: error.approvalId } : {}) } };
}

/** Read a request body: capped, drained when too large, JSON only. */
function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    let tooBig = Number(req.headers["content-length"]) > limit;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) tooBig = true;
      if (tooBig) {
        chunks = [];
        // drain a little so the client reads the 413; give up on floods
        if (size > limit * 8) req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => (tooBig ? reject(httpError(413, "http/body-too-large", `Request body exceeds ${limit} bytes`)) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

async function readJson(req, { allowArray = false } = {}) {
  const raw = await readBody(req);
  if (!raw.length) return allowArray ? null : {};
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw httpError(415, "http/json-only", "Request bodies must be application/json");
  let body;
  try { body = JSON.parse(raw.toString("utf8")); } catch (error) { throw httpError(400, "http/invalid-json", `Invalid JSON body: ${error.message}`); }
  if (!body || typeof body !== "object" || (Array.isArray(body) && !allowArray)) throw httpError(400, "http/invalid-json", "A JSON object body is required");
  return body;
}

function isLoopbackAddress(host) {
  if (host === undefined || host === null) return false;
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "0.0.0.0" || h === "::") return false;
  if (h === "localhost" || h === "::1") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice(7) : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * The Host header names this server: exactly localhost, 127.x.y.z or [::1],
 * with the port it listens on (no port means the scheme's default). Any other
 * name, *.localhost included, could be a DNS-rebinding page and is refused.
 */
export function loopbackHostHeader(hostHeader, port, secure = false) {
  const raw = String(hostHeader ?? "").trim().toLowerCase();
  const match = /^(localhost|127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|\[::1\])(?::(\d{1,5}))?$/.exec(raw);
  if (!match) return false;
  const given = match[2] === undefined ? (secure ? 443 : 80) : Number(match[2]);
  return port === undefined || given === Number(port);
}

/** Origin (else Referer) must name the same host the request was sent to. */
function originState(req) {
  const host = String(req.headers.host || "").toLowerCase();
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  const source = origin ?? referer;
  if (source === undefined) return "absent";
  if (!source || source === "null") return "mismatch";
  try { return new URL(source).host.toLowerCase() === host ? "match" : "mismatch"; } catch { return "mismatch"; }
}

/**
 * Settings as shown: a field whose key names a secret reads "set" or "not set"
 * instead of its value. Under such a key, every value inside is redacted too.
 */
export function redactSecrets(value, secret = false) {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, secret));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value)) out[key] = redactSecrets(v, secret || SECRET_FIELD.test(key));
    return out;
  }
  if (!secret) return value;
  return value === undefined || value === null || value === "" ? "not set" : "set";
}

/**
 * Incoming settings: a secret value reading "set" keeps the stored value;
 * "not set" or "" clears it; anything else replaces it.
 */
export function mergeSecrets(incoming, stored, secret = false) {
  if (Array.isArray(incoming)) return incoming.map((v, i) => mergeSecrets(v, Array.isArray(stored) ? stored[i] : undefined, secret));
  if (incoming && typeof incoming === "object") {
    const out = {};
    const from = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
    for (const [key, v] of Object.entries(incoming)) {
      const value = mergeSecrets(v, from[key], secret || SECRET_FIELD.test(key));
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (!secret) return incoming;
  if (incoming === "set") return stored !== undefined && stored !== "" && (stored === null || typeof stored !== "object") ? stored : undefined;
  if (incoming === "not set" || incoming === "" || incoming === null || incoming === undefined) return undefined;
  return incoming;
}

function trimArrays(value, max = 20) {
  if (Array.isArray(value)) return value.slice(0, max).map((v) => trimArrays(v, max));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trimArrays(v, max)]));
  return value;
}

function timeOf(value) {
  if (typeof value === "number") return value;
  const t = Date.parse(value ?? "");
  return Number.isFinite(t) ? t : 0;
}

// ---------------------------------------------------------------- views

/**
 * Approvals with the tool, exact arguments and agent, and what the gate says
 * about the call (core/gate.mjs describeApproval): who made the request, why,
 * its floor, and whether the gate would refuse the call outright. Those are
 * worked out from the call itself, so an agent cannot make its own request
 * look safer than it is.
 */
export function approvalViews(rows) {
  const meta = new Map();
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 200) {
    const slice = ids.slice(i, i + 200);
    const marks = slice.map(() => "?").join(",");
    const found = all(
      `SELECT json_extract(payload,'$.approvalId') id, json_extract(payload,'$.reason') reason, json_extract(payload,'$.floor') floor, json_extract(payload,'$.grantKey') grantKey
       FROM ledger WHERE kind='tool.paused' AND json_valid(payload) AND json_extract(payload,'$.approvalId') IN (${marks})`,
      ...slice,
    );
    for (const row of found) meta.set(row.id, row);
  }
  return rows.map((row) => {
    const tool = row.action.startsWith("tool.") ? row.action.slice(5) : null;
    const m = meta.get(row.id);
    let described;
    try { described = describeApproval(row); }
    catch (error) { described = { origin: "agent", originText: "the agent asked for this approval itself", reason: null, floor: null, refusedByGate: `the gate could not judge this call (${String(error.message || error).slice(0, 200)})` }; }
    const floorClass = described.floor ?? null;
    return {
      id: row.id,
      tool,
      action: row.action,
      arguments: row.payload,
      agent: row.actor,
      origin: described.origin,
      originText: described.originText,
      reason: described.reason ?? null,
      floor: Boolean(floorClass),
      floorClass,
      refusedByGate: described.refusedByGate ?? null,
      grantKey: m?.grantKey ?? null,
      status: row.status,
      created: row.created,
      expires: row.expires,
      decidedBy: row.decidedBy,
      decidedAt: row.decidedAt,
      decisionReason: row.reason,
    };
  });
}

function agentView(agent) {
  const requested = MODES.includes(agent.mode) ? agent.mode : "ask";
  let ladder;
  try { ladder = certLadder(agent.id); } catch { ladder = { level: 0, currentStreak: 0, bestStreak: 0, totals: {} }; }
  const effective = effectiveMode(requested, ladder.level);
  return {
    id: agent.id,
    role: agent.role,
    description: agent.description ?? "",
    status: agent.status,
    defaultTools: Array.isArray(agent.defaultTools) ? agent.defaultTools : [],
    ungated: ["operator", "kernel"].includes(agent.id),
    requestedMode: requested,
    modeSet: agent.mode ?? null,
    effectiveMode: effective.mode,
    modeLowered: effective.lowered ? effective.reason : null,
    certLevel: ladder.level,
    cert: { currentStreak: ladder.currentStreak, bestStreak: ladder.bestStreak, totals: ladder.totals },
    grants: listGrants(agent.id).map((g) => ({ key: g.key, created: g.created, createdBy: g.createdBy })),
  };
}

// ---------------------------------------------------------------- routes

/**
 * The route table. Every entry needs the owner's session. Exported so tests
 * can enumerate it.
 */
export const ROUTES = [];
function route(method, pattern, handler) {
  const names = [];
  const regex = new RegExp("^" + pattern.replace(/:([a-z]+)/g, (_, name) => { names.push(name); return "([^/]+)"; }) + "$");
  ROUTES.push({ method, path: pattern, regex, names, handler });
}

async function tool(name, input) {
  return (await callTool(name, input, { actor: "operator" })).result;
}

function requireLibraryTool(name) {
  if (!getTool(name)) throw httpError(503, "tools/not-registered", `The ${name} tool is not registered: tools/register.mjs has not been loaded in this build`);
}

function textOf(body, field = "text", max = 32768) {
  const value = body[field];
  if (typeof value !== "string" || !value.trim()) throw httpError(400, "http/invalid-input", `${field} is required`);
  if (value.length > max) throw httpError(400, "http/invalid-input", `${field} is longer than ${max} characters`);
  return value;
}

route("GET", "/api/session", async () => ({ owner: true, version: VERSION }));

route("POST", "/api/logout", async ({ req, res, ctx }) => {
  ctx.auth.endSession(sessionFromRequest(req));
  res.setHeader("set-cookie", clearSessionCookie({ secure: Boolean(req.socket.encrypted) }));
  return { loggedOut: true };
});

route("GET", "/api/status", async () => ({ status: await tool("os_status", {}) }));
route("GET", "/api/tools", async () => ({ tools: listTools() }));
route("POST", "/api/tools/:name", async ({ params, body }) => {
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(params.name)) throw httpError(400, "http/invalid-input", "Invalid tool name");
  if (params.name === "approval_decide") throw httpError(400, "http/use-approvals-route", "Decide approvals with POST /api/approvals/:id/decide");
  const input = body.input && typeof body.input === "object" && !Array.isArray(body.input) ? body.input : {};
  return await callTool(params.name, input, { actor: "operator" });
});

// threads and messages
route("GET", "/api/threads", async ({ ctx }) => ({ threads: (await ctx.runtime.listThreads()) ?? [] }));
route("GET", "/api/threads/:id", async ({ ctx, params }) => {
  const thread = await ctx.runtime.getThread(params.id);
  if (!thread) throw httpError(404, "http/not-found", `No thread ${params.id}`);
  return { thread };
});
route("POST", "/api/threads/:id/messages", async ({ ctx, params, body }) => {
  const text = textOf(body);
  const thread = await ctx.runtime.getThread(params.id);
  if (!thread) throw httpError(404, "http/not-found", `No thread ${params.id}`);
  const agent = typeof body.agent === "string" && body.agent ? body.agent : thread.agent;
  if (!getAgent(agent)) throw httpError(400, "http/invalid-input", `Unknown agent ${agent}`);
  return { httpStatus: 202, ...(await ctx.runtime.postMessage({ threadId: params.id, agent, text, actor: "operator" })) };
});
route("POST", "/api/messages", async ({ ctx, body }) => {
  const text = textOf(body);
  const agent = body.agent;
  if (typeof agent !== "string" || !ID.test(agent) || !getAgent(agent)) throw httpError(400, "http/invalid-input", `Unknown agent ${agent}`);
  if (agent === "kernel") throw httpError(400, "http/invalid-input", "The kernel does not take messages");
  return { httpStatus: 202, ...(await ctx.runtime.postMessage({ agent, text, actor: "operator" })) };
});

// jobs
/** A job with the owner's verdict on it, if any. */
function withVerdict(job) {
  if (!job || typeof job !== "object" || typeof job.id !== "string") return job;
  const mark = verdictForJob(job.id);
  if (!mark) return { ...job, verdict: null };
  const row = get("SELECT verdict FROM adjudications WHERE id=?", mark.adjudication);
  return { ...job, verdict: row?.verdict ?? "recorded", verdictAt: mark.created };
}

route("GET", "/api/jobs", async ({ ctx, query }) => ({ jobs: ((await ctx.runtime.listJobs(query.status ? { status: query.status } : {})) ?? []).map(withVerdict) }));
route("GET", "/api/jobs/:id", async ({ ctx, params }) => {
  const job = await ctx.runtime.getJob(params.id);
  if (!job) throw httpError(404, "http/not-found", `No job ${params.id}`);
  return { job: withVerdict(job) };
});
// the owner's verdict on a finished job: the only way an agent's cert level, and so its mode, rises
route("POST", "/api/jobs/:id/verdict", async ({ ctx, params, body }) => {
  if (!["VERIFIED", "INVALID"].includes(body.verdict)) throw httpError(400, "http/invalid-input", 'verdict must be "VERIFIED" or "INVALID"');
  if (body.note !== undefined && typeof body.note !== "string") throw httpError(400, "http/invalid-input", "note must be a string");
  const job = await ctx.runtime.getJob(params.id);
  if (!job) throw httpError(404, "http/not-found", `No job ${params.id}`);
  if (job.status !== "completed") throw httpError(400, "verdict/not-completed", `Only a completed job can be judged; job ${params.id} is ${job.status}`);
  if (typeof job.agent !== "string" || !getAgent(job.agent)) throw httpError(400, "verdict/unknown-agent", `Job ${params.id} has no registered agent`);
  if (verdictForJob(job.id)) throw httpError(400, "verdict/already", `Job ${params.id} already has a verdict`);
  const recorded = recordOwnerVerdict({ jobId: job.id, agent: job.agent, verdict: body.verdict, note: (body.note ?? "").slice(0, 1000), by: "operator", jobStatus: job.status });
  ctx.bus.emit("event", { type: "verdict", jobId: job.id, agent: job.agent, verdict: body.verdict, level: recorded.cert.level });
  return { verdict: { id: recorded.id, jobId: recorded.jobId, agent: recorded.agent, verdict: recorded.verdict }, cert: recorded.cert, agent: agentView(getAgent(job.agent)) };
});
route("POST", "/api/jobs/:id/cancel", async ({ ctx, params }) => ({ job: await ctx.runtime.cancelJob(params.id) }));

// approvals: decided only here, only by the owner's session
route("GET", "/api/approvals", async ({ query }) => ({ approvals: approvalViews(listApprovals({ status: query.status || "", limit: Number(query.limit) || 100 })) }));
route("POST", "/api/approvals/:id/decide", async ({ ctx, params, body }) => {
  if (!["approved", "denied"].includes(body.decision)) throw httpError(400, "http/invalid-input", 'decision must be "approved" or "denied"');
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 1000) : "";
  if (body.decision === "approved") {
    const current = getApproval(params.id);
    const refused = current && current.status === "pending" ? approvalViews([current])[0].refusedByGate : null;
    if (refused) throw httpError(400, "approval/refused-by-gate", `The gate refuses this call, so approving it would not let it run: ${refused}. Deny it instead.`);
  }
  const approval = await tool("approval_decide", { id: params.id, actor: "operator", decision: body.decision, ...(reason ? { reason } : {}) });
  ctx.bus.emit("event", { type: "approval", id: params.id, status: approval.status, decision: body.decision });
  let runtime = { notified: true };
  try { await ctx.runtime.onApprovalDecided(params.id); }
  catch (error) { runtime = { notified: false, error: String(error.message || error) }; }
  return { approval: approvalViews([approval])[0], runtime };
});

// grants
route("GET", "/api/grants", async ({ query }) => ({ grants: listGrants(query.agent || "") }));
route("POST", "/api/grants", async ({ body }) => ({ httpStatus: 201, grant: addGrant({ key: body.key, agent: body.agent, by: "operator" }) }));
route("DELETE", "/api/grants", async ({ body, query }) => {
  const key = body.key ?? query.key;
  const agent = body.agent ?? query.agent;
  if (typeof key !== "string" || typeof agent !== "string") throw httpError(400, "http/invalid-input", "key and agent are required");
  return { grant: revokeGrant({ key, agent, by: "operator" }) };
});

// agents
route("GET", "/api/agents", async () => ({ agents: listAgents({ limit: 500 }).map(agentView), modes: MODES }));
route("POST", "/api/agents/:id/mode", async ({ params, body }) => {
  if (!MODES.includes(body.mode)) throw httpError(400, "http/invalid-input", `mode must be one of ${MODES.join(", ")}`);
  const existing = getAgent(params.id);
  if (!existing) throw httpError(404, "http/not-found", `Unknown agent ${params.id}`);
  if (["kernel", "operator"].includes(existing.id)) throw httpError(400, "http/invalid-input", `${existing.id} is not gated and has no mode`);
  const { created, updated, ...manifest } = existing;
  registerAgent({ ...manifest, mode: body.mode });
  appendLedger("agent.mode", "operator", { agent: existing.id, mode: body.mode });
  return { agent: agentView(getAgent(existing.id)) };
});

// agent tokens for /mcp
route("GET", "/api/agent-tokens", async ({ ctx }) => ({ tokens: ctx.auth.listAgentTokens() }));
route("POST", "/api/agent-tokens", async ({ ctx, body }) => {
  const agent = body.agent;
  if (typeof agent !== "string" || !ID.test(agent) || !getAgent(agent)) throw httpError(400, "http/invalid-input", `Unknown agent ${agent}`);
  if (["kernel", "operator"].includes(agent)) throw httpError(400, "http/invalid-input", `A token cannot act as ${agent}`);
  const label = typeof body.label === "string" ? body.label.slice(0, 200) : "";
  const created = ctx.auth.createAgentToken({ agent, label });
  appendLedger("agent-token.create", "operator", { id: created.id, agent, label });
  return { httpStatus: 201, token: created, note: "The token is shown once. It acts as this agent on /mcp; it cannot decide approvals." };
});
route("DELETE", "/api/agent-tokens/:id", async ({ ctx, params }) => {
  const revoked = ctx.auth.revokeAgentToken(params.id);
  if (!revoked) throw httpError(404, "http/not-found", `No live token ${params.id}`);
  appendLedger("agent-token.revoke", "operator", { id: params.id });
  return { revoked: true, id: params.id };
});

// library and knowledge
route("GET", "/api/library/search", async ({ query }) => {
  requireLibraryTool("library_search");
  const q = String(query.q ?? "").trim();
  if (!q) throw httpError(400, "http/invalid-input", "q is required");
  return { results: await tool("library_search", { query: q, ...(query.limit ? { limit: Number(query.limit) } : {}) }) };
});
route("GET", "/api/library/page", async ({ query }) => {
  requireLibraryTool("library_page");
  if (!query.book || !query.path) throw httpError(400, "http/invalid-input", "book and path are required");
  return { page: await tool("library_page", { book: query.book, path: query.path }) };
});
route("GET", "/api/places", async ({ query }) => {
  requireLibraryTool("place_lookup");
  const q = String(query.q ?? "").trim();
  if (!q) throw httpError(400, "http/invalid-input", "q is required");
  return { answer: await tool("place_lookup", { question: q }) };
});
route("GET", "/api/knowledge/search", async ({ query }) => {
  requireLibraryTool("query_knowledge");
  const q = String(query.q ?? "").trim();
  if (!q) throw httpError(400, "http/invalid-input", "q is required");
  return { results: await tool("query_knowledge", { query: q, ...(query.limit ? { limit: Number(query.limit) } : {}) }) };
});
route("POST", "/api/knowledge/ingest", async ({ body }) => {
  requireLibraryTool("knowledge_ingest");
  const input = typeof body.path === "string" && body.path ? { path: body.path } : { title: textOf(body, "title", 300), text: textOf(body, "text", 900_000) };
  return { httpStatus: 201, ingested: await tool("knowledge_ingest", input) };
});

// the knowledge base's embedder: keep the vectors for a new embedding model, or empty the store to re-index
route("POST", "/api/knowledge/embedder", async ({ ctx, body }) => {
  if (!["confirm", "reset"].includes(body.action)) throw httpError(400, "http/invalid-input", 'action must be "confirm" or "reset"');
  if (typeof ctx.knowledgeEmbedder !== "function") throw httpError(503, "knowledge/unavailable", "The knowledge base's embedder cannot be changed in this build (no embedder action was given to the server)");
  const embedder = await ctx.knowledgeEmbedder(body.action);
  appendLedger("knowledge.embedder", "operator", { action: body.action, result: embedder?.after?.by ?? null, model: embedder?.model ?? null });
  return { embedder };
});

// the record
route("GET", "/api/ledger", async ({ query }) => ({
  ledger: listLedger({ limit: Number(query.limit) || 100, kind: query.kind || "", before: Number(query.before) || 0 }),
}));
route("GET", "/api/ledger/verify", async () => {
  const ledger = verifyLedger();
  let wal;
  try { wal = trimArrays(verifyWal({ repair: false })); } catch (error) { wal = { ok: false, error: String(error.message || error) }; }
  let mirror;
  try {
    const m = reconcileMirror({ repair: false });
    mirror = { ok: m.ok, action: m.action, rows: m.rows, missing: m.missing.length, orphans: m.orphans.length, firstMissing: m.missing.slice(0, 20), firstOrphans: m.orphans.slice(0, 20) };
  } catch (error) { mirror = { ok: false, error: String(error.message || error) }; }
  return { verification: { ok: Boolean(ledger.ok && wal.ok && mirror.ok), ledger: { ...ledger, errors: ledger.errors.slice(0, 20) }, wal, mirror } };
});

route("GET", "/api/inbox", async ({ ctx }) => {
  const jobs = (await ctx.runtime.listJobs({})) ?? [];
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const status = (job) => String(job.status ?? "").toLowerCase();
  const finishedAt = (job) => timeOf(job.finished ?? job.finishedAt ?? job.updated ?? job.updatedAt ?? job.created ?? job.createdAt);
  return {
    approvals: approvalViews(listApprovals({ status: "pending", limit: 200 })),
    waiting: jobs.filter((job) => /wait|review|paus|block/.test(status(job))),
    failed: jobs.filter((job) => /fail|error/.test(status(job))),
    finished: jobs.filter((job) => /complet|done|succe|finish/.test(status(job)) && finishedAt(job) >= dayAgo).map(withVerdict),
  };
});

// settings
route("GET", "/api/settings", async () => ({ settings: redactSecrets(kvGet("omni.settings", {})) }));
route("PUT", "/api/settings", async ({ ctx, body }) => {
  const incoming = body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings : body;
  const stored = kvGet("omni.settings", {});
  const merged = mergeSecrets(incoming, stored);
  kvSet("omni.settings", merged);
  appendLedger("settings.update", "operator", { keys: Object.keys(merged).sort() });
  // the live settings object the server was given follows the stored one
  if (ctx.settings && typeof ctx.settings === "object") {
    for (const key of Object.keys(ctx.settings)) delete ctx.settings[key];
    Object.assign(ctx.settings, merged);
  }
  return { settings: redactSecrets(merged) };
});

// events
route("GET", "/api/events", async ({ req, res, ctx }) => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write("retry: 3000\n\n: connected\n\n");
  const send = (event) => {
    let text;
    try { text = JSON.stringify(event); } catch { return; }
    res.write(`data: ${text}\n\n`);
  };
  ctx.runtime.events?.on?.("event", send);
  ctx.bus.on("event", send);
  const heartbeat = setInterval(() => res.write(`: heartbeat ${Date.now()}\n\n`), ctx.heartbeatMs);
  const done = () => {
    clearInterval(heartbeat);
    ctx.runtime.events?.off?.("event", send);
    ctx.bus.off("event", send);
    ctx.streams.delete(res);
  };
  ctx.streams.add(res);
  req.on("close", done);
  res.on("close", done);
  return undefined; // the response stays open
});

// ---------------------------------------------------------------- MCP over HTTP

function offeredTools(agent) {
  return listTools()
    .filter((t) => t.name !== "approval_decide" && actorCan(agent, t.name))
    .map((t) => ({
      name: t.name,
      description: `${t.description} Effect: ${t.effect}.${t.floor ? ` Always asks the owner (${t.floor}).` : ""}`,
      inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.effect === "read", destructiveHint: false, idempotentHint: t.effect === "idempotent", openWorldHint: t.effect === "external" },
    }));
}

async function mcpMessage(message, agent, ctx) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const { id, method, params } = message;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, text) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
  if (typeof method !== "string") return fail(-32600, "Invalid request");
  if (method.startsWith("notifications/")) return null;
  if (method === "initialize") {
    return reply({
      protocolVersion: params?.protocolVersion || "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "omni-fraymus-os", version: VERSION },
      instructions: `Every call acts as agent ${agent} and passes the owner's gate. A call that needs the owner's approval returns isError with code tool/approval-required and an approvalId; after the owner approves, send the same call again with params._meta.approvalId. Approvals cannot be decided here.`,
    });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: offeredTools(agent) });
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== "string") return fail(-32602, "tools/call requires a string name");
    // deciding an approval is the owner's act, in person; it is not offered here
    if (name === "approval_decide") return fail(-32601, "approval_decide is not offered over /mcp: only the owner decides approvals");
    const approvalId = typeof params?._meta?.approvalId === "string" ? params._meta.approvalId : undefined;
    try {
      const result = await callTool(name, args, { actor: agent, ...(approvalId ? { approvalId } : {}) });
      return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
    } catch (error) {
      if (error.code === "tool/approval-required" && error.approvalId) {
        ctx.bus.emit("event", { type: "approval", id: error.approvalId, status: "pending", agent, tool: name, via: "mcp" });
      }
      const value = { ok: false, error: { code: error.code || "tool/execution-failed", message: String(error.message || error), tool: name, ...(error.approvalId ? { approvalId: error.approvalId } : {}) } };
      return reply({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: true });
    }
  }
  return fail(-32601, `Method not implemented: ${method}`);
}

async function handleMcp(req, res, ctx) {
  if (req.method !== "POST") return sendJson(res, 405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST for MCP requests" } }, { allow: "POST" });
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ""))?.[1];
  const who = bearer ? ctx.auth.agentForToken(bearer) : null;
  if (!who) return sendJson(res, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "An agent token is required: Authorization: Bearer <token> (made by the owner, revocable)" } }, { "www-authenticate": 'Bearer realm="omni-mcp"' });
  if (!getAgent(who.agent)) return sendJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32001, message: `The token's agent ${who.agent} is no longer registered` } });
  const body = await readJson(req, { allowArray: true });
  if (body === null) return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Empty body" } });
  const batch = Array.isArray(body);
  const replies = [];
  for (const message of batch ? body : [body]) {
    const out = await mcpMessage(message, who.agent, ctx);
    if (out) replies.push(out);
  }
  if (!replies.length) { res.writeHead(202, { "cache-control": "no-store" }); return res.end(); }
  return sendJson(res, 200, batch ? replies : replies[0]);
}

// ---------------------------------------------------------------- static UI

// Answers for a path the static server will not serve. Fixed text: never the
// file-system path, never an error message from the file system.
const BAD_PATH = { ok: false, error: { code: "http/bad-path", message: "Bad path" } };
const NOT_FOUND = { ok: false, error: { code: "http/not-found", message: "Not found" } };

async function serveStatic(req, res, pathname) {
  let clean;
  try { clean = decodeURIComponent(pathname); } catch { return sendJson(res, 400, BAD_PATH); }
  // a null byte, a backslash, a drive letter, a dot segment or a control character is never a UI file
  if (/[\x00-\x1f\x7f\\:]/.test(clean) || clean.split("/").some((part) => part === ".." || part === ".")) return sendJson(res, 400, BAD_PATH);
  if (clean === "/") clean = "/index.html";
  const file = path.resolve(uiRoot, `.${clean}`);
  const relative = path.relative(uiRoot, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return sendJson(res, 400, BAD_PATH);
  let data;
  try { data = await fs.readFile(file); }
  catch { return sendJson(res, 404, NOT_FOUND); }
  res.writeHead(200, { "content-type": MIME.get(path.extname(file).toLowerCase()) || "application/octet-stream", "content-length": data.length, "cache-control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : data);
}

// ---------------------------------------------------------------- server

/**
 * @param {object} options
 * @param {object} options.runtime   the agent runtime (docs/INTERFACES.md)
 * @param {object} [options.settings] the live settings object
 * @param {string} [options.home]     the home folder (owner.key lives here)
 * @param {() => number} [options.now] clock for auth (tests)
 * @param {number} [options.heartbeatMs] SSE heartbeat interval (15 s)
 * @param {(action: "confirm"|"reset") => Promise<object>} [options.knowledgeEmbedder]
 *   confirms or resets the knowledge store's embedder (POST /api/knowledge/embedder)
 */
export function createServer({ runtime, settings = {}, home = coreHome, now = Date.now, heartbeatMs = 15_000, knowledgeEmbedder = null } = {}) {
  if (!runtime || typeof runtime.postMessage !== "function") throw Error("createServer needs a runtime (see docs/INTERFACES.md, Agent runtime)");
  const auth = createAuth({ home, now });
  const ctx = { runtime, settings, auth, bus: new EventEmitter(), heartbeatMs, streams: new Set(), anyHost: false, knowledgeEmbedder };
  ctx.bus.setMaxListeners(0);
  runtime.events?.setMaxListeners?.(0);

  async function handle(req, res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const method = req.method || "GET";
    let url;
    try { url = new URL(req.url || "/", "http://localhost"); } catch { return sendJson(res, 400, { ok: false, error: { code: "http/bad-url", message: "Bad URL" } }); }
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const isRead = method === "GET" || method === "HEAD";

    // a loopback server answers only to loopback names (no DNS rebinding)
    if (!ctx.anyHost && !loopbackHostHeader(req.headers.host, req.socket.localPort, Boolean(req.socket.encrypted))) return sendJson(res, 421, { ok: false, error: { code: "http/host-refused", message: "This server answers only to localhost, 127.0.0.1 or [::1]" } });

    if (isRead && pathname === "/health") return sendJson(res, 200, { ok: true });
    if (isRead && pathname === "/launch") return handleLaunch(req, res, url);

    // mutations need the page's own origin. /mcp takes a bearer token, not a
    // cookie, so a request with no Origin or Referer at all (a program, not a
    // browser) is not a cross-site risk there; a mismatching one is refused.
    if (!isRead) {
      const origin = originState(req);
      if (origin === "mismatch" || (origin === "absent" && pathname !== "/mcp")) {
        return sendJson(res, 403, { ok: false, error: { code: "http/origin-refused", message: "Requests that change something need an Origin (or Referer) matching this server" } });
      }
    }

    if (pathname === "/mcp") return handleMcp(req, res, ctx);

    const session = sessionFromRequest(req);
    if (!auth.sessionValid(session)) {
      if (pathname.startsWith("/api/") || pathname === "/api") return sendJson(res, 401, { ok: false, error: { code: "auth/session-required", message: "Sign in with the launch link printed in the terminal" } });
      res.writeHead(302, { location: "/launch", "cache-control": "no-store" });
      return res.end();
    }

    if (pathname.startsWith("/api/")) {
      const matches = ROUTES.filter((r) => r.regex.test(pathname));
      if (!matches.length) return sendJson(res, 404, { ok: false, error: { code: "http/not-found", message: `No route for ${method} ${pathname}` } });
      const entry = matches.find((r) => r.method === method || (method === "HEAD" && r.method === "GET"));
      if (!entry) return sendJson(res, 405, { ok: false, error: { code: "http/method-not-allowed", message: `${method} is not allowed on ${pathname}` } }, { allow: [...new Set(matches.map((r) => r.method))].join(", ") });
      const params = {};
      const found = entry.regex.exec(pathname);
      for (const [i, name] of entry.names.entries()) {
        let value;
        try { value = decodeURIComponent(found[i + 1]); } catch { value = ""; }
        if (!ID.test(value)) return sendJson(res, 400, { ok: false, error: { code: "http/invalid-input", message: `Invalid ${name}` } });
        params[name] = value;
      }
      const query = Object.fromEntries(url.searchParams.entries());
      const body = isRead ? {} : await readJson(req);
      const out = await entry.handler({ req, res, ctx, params, query, body });
      if (out === undefined) return; // the handler answered (SSE)
      const { httpStatus = 200, ...rest } = out;
      return sendJson(res, httpStatus, { ok: true, ...rest });
    }

    if (isRead) return serveStatic(req, res, pathname);
    return sendJson(res, 405, { ok: false, error: { code: "http/method-not-allowed", message: `${method} is not allowed here` } });
  }

  function handleLaunch(req, res, url) {
    const token = url.searchParams.get("token");
    const session = token ? auth.consumeLaunch(token) : null;
    if (session) {
      res.writeHead(302, { location: "/", "set-cookie": sessionCookie(session, { secure: Boolean(req.socket.encrypted) }), "cache-control": "no-store" });
      return res.end();
    }
    if (!token && auth.sessionValid(sessionFromRequest(req))) {
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      return res.end();
    }
    const minutes = LAUNCH_TTL_MS / 60000;
    return sendHtml(res, 401, "Omni Fraymus OS: sign in", [
      token ? "This launch link has already been used or has expired." : "You are not signed in.",
      "Open the launch link printed in the terminal where Omni Fraymus OS was started.",
      `A launch link works once, for ${minutes} minutes. To print a new one, run: node server/main.mjs launch-link`,
    ]);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, statusFor(error), errorBody(error));
      else res.end();
    });
  });

  // Refuse a non-loopback address unless the owner opted in.
  const listen = server.listen.bind(server);
  server.listen = (...args) => {
    let host;
    if (args[0] && typeof args[0] === "object") host = args[0].host;
    else if (typeof args[1] === "string") host = args[1];
    if (!isLoopbackAddress(host)) {
      if (process.env.OMNI_ALLOW_LAN !== "1") {
        throw Object.assign(new Error(`Refusing to listen on ${host ? host : "every interface"}: Omni Fraymus OS listens on loopback (127.0.0.1) only. Set OMNI_ALLOW_LAN=1 to listen on a LAN address; every route still needs the owner's session or an agent token.`), { code: "LISTEN_REFUSED" });
      }
      ctx.anyHost = true;
    } else ctx.anyHost = false;
    return listen(...args);
  };

  server.on("close", () => { for (const res of ctx.streams) res.end(); });
  server.auth = auth;
  server.bus = ctx.bus;
  /** End open event streams and stop accepting connections. */
  server.shutdown = () => new Promise((resolve) => {
    for (const res of ctx.streams) res.end();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
  return server;
}
