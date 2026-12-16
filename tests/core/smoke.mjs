// Smoke test: start the real entry point (server/main.mjs) in its own process
// on a fresh home, sign in with the launch link it prints, and check that the
// system answers and its record verifies. Run with `npm run smoke`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "omni-smoke-"));
const child = spawn(process.execPath, [path.join(root, "server", "main.mjs")], {
  env: { ...process.env, OMNI_HOME: home, OMNI_PORT: "0", OMNI_HOST: "127.0.0.1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (d) => { out += d; });
child.stderr.on("data", (d) => { out += d; });
// wait for the server to exit before removing its files (Windows keeps them locked until then)
const stop = async () => {
  if (child.exitCode === null) { const exited = new Promise((r) => child.once("exit", r)); child.kill(); await exited; }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
};

try {
  const link = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no launch link within 60 s:\n${out}`)), 60_000);
    child.stdout.on("data", () => {
      const m = /(http:\/\/127\.0\.0\.1:\d+)(\/launch\?token=[A-Za-z0-9_-]+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ base: m[1], path: m[2] }); }
    });
    child.on("exit", (code) => reject(new Error(`main.mjs exited ${code}:\n${out}`)));
  });
  const health = await fetch(`${link.base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await fetch(`${link.base}/api/status`)).status, 401, "nothing without signing in");
  const launch = await fetch(`${link.base}${link.path}`, { redirect: "manual" });
  const cookie = launch.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "the launch link signs in");
  assert.equal((await fetch(`${link.base}${link.path}`, { redirect: "manual" })).headers.get("set-cookie"), null, "and works only once");
  const get = async (p) => { const r = await fetch(`${link.base}${p}`, { headers: { cookie } }); assert.equal(r.status, 200, p); return r.json(); };
  const status = await get("/api/status");
  const verify = await get("/api/ledger/verify");
  const tools = await get("/api/tools");
  const names = (tools.tools ?? tools).map((t) => t.name);
  for (const name of ["library_search", "query_knowledge", "run_shell", "routine_create", "read_skill"]) assert.ok(names.includes(name), `tool ${name} is registered`);
  const page = await fetch(`${link.base}/`, { headers: { cookie } });
  assert.match(await page.text(), /Omni Fraymus OS/);
  console.log(JSON.stringify({ ok: true, tools: names.length, status: Object.keys(status), verify }, null, 2));
} finally {
  await stop();
}
