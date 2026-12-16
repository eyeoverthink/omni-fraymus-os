// Shared helpers for the server tests. Nothing here imports the core: each
// test file sets OMNI_HOME first and then imports the server.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

export function freshHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `omni-server-${name}-`));
}

/** A runtime that implements the contract in docs/INTERFACES.md and records every call. */
export function fakeRuntime() {
  const events = new EventEmitter();
  const threads = new Map();
  const jobs = new Map();
  const calls = { postMessage: [], onApprovalDecided: [], cancelJob: [], recover: 0 };
  let n = 0;
  return {
    events,
    calls,
    threads,
    jobs,
    async postMessage({ threadId, agent, text, actor = "operator" }) {
      calls.postMessage.push({ threadId, agent, text, actor });
      let thread = threadId ? threads.get(threadId) : null;
      if (threadId && !thread) throw new Error(`Unknown thread ${threadId}`);
      if (!thread) {
        thread = { id: `t${++n}`, agent, title: text.slice(0, 40), messages: [] };
        threads.set(thread.id, thread);
      }
      const messageId = `m${++n}`;
      thread.messages.push({ id: messageId, role: "owner", text, actor });
      const jobId = `j${++n}`;
      jobs.set(jobId, { id: jobId, threadId: thread.id, agent, status: "queued", created: Date.now() });
      events.emit("event", { type: "message", threadId: thread.id, jobId, messageId });
      return { threadId: thread.id, messageId, jobId };
    },
    async listThreads() { return [...threads.values()].map(({ messages, ...rest }) => rest); },
    async getThread(id) { return threads.get(id) ?? null; },
    async listJobs({ status } = {}) { return [...jobs.values()].filter((j) => !status || j.status === status); },
    async getJob(id) { return jobs.get(id) ?? null; },
    async cancelJob(id) {
      calls.cancelJob.push(id);
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job ${id}`);
      job.status = "cancelled";
      return job;
    },
    async onApprovalDecided(id) { calls.onApprovalDecided.push(id); },
    async recover() { calls.recover += 1; },
  };
}

export async function start(createServer, options) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** Sign in with a launch link; returns the cookie pair to send back. */
export async function login(server, base) {
  const response = await fetch(base + server.auth.launchUrl(), { redirect: "manual" });
  if (response.status !== 302) throw new Error(`launch failed: ${response.status}`);
  return response.headers.get("set-cookie").split(";")[0];
}

/** A small client that sends the cookie and a matching Origin. */
export function client(base, cookie) {
  const request = async (method, url, body, headers = {}) => {
    const init = { method, headers: { ...(cookie ? { cookie } : {}), ...(method === "GET" || method === "HEAD" ? {} : { origin: base }), ...headers }, redirect: "manual" };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      if (!("content-type" in init.headers)) init.headers["content-type"] = "application/json";
    }
    const response = await fetch(base + url, init);
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, body: json };
  };
  return {
    request,
    get: (url, headers) => request("GET", url, undefined, headers),
    post: (url, body = {}, headers) => request("POST", url, body, headers),
    put: (url, body = {}, headers) => request("PUT", url, body, headers),
    del: (url, body, headers) => request("DELETE", url, body, headers),
  };
}

/** Read Server-Sent Events from a fetch response until `until` returns true. */
export async function readEvents(response, until, timeoutMs = 5000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seen = { comments: [], events: [] };
  const deadline = Date.now() + timeoutMs;
  try {
    while (!until(seen)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for events; saw ${JSON.stringify(seen)}`);
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("event read timed out")), Math.max(1, deadline - Date.now())).unref()),
      ]);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) seen.comments.push(line.slice(1).trim());
          else if (line.startsWith("data: ")) seen.events.push(JSON.parse(line.slice(6)));
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return seen;
}
