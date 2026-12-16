import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { freshHome } from "./helpers.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const home = freshHome("main");

function run(args, env, { until, timeoutMs = 60000 } = {}) {
  const child = spawn(process.execPath, ["server/main.mjs", ...args], { cwd: root, env: { ...process.env, OMNI_HOME: home, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out; stdout: ${out}\nstderr: ${err}`)), timeoutMs);
    timer.unref();
    const check = () => { if (until && until(out)) { clearTimeout(timer); resolve({ out, err, code: null }); } };
    child.stdout.on("data", check);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ out, err, code }); });
  });
  return { child, done };
}

test("main boots, listens on loopback, prints a launch link that signs the owner in once", async (t) => {
  const server = run([], { OMNI_PORT: "0", OMNI_HOST: "127.0.0.1" }, { until: (out) => /Sign in by opening this link once.*\/launch\?token=\S+/.test(out) });
  t.after(() => server.child.kill());
  const { out } = await server.done;
  const base = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)[1];
  const link = /(http:\/\/\S+\/launch\?token=\S+)/.exec(out)[1];
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/status`)).status, 401);

  const first = await fetch(link, { redirect: "manual" });
  assert.equal(first.status, 302);
  const cookie = first.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(link, { redirect: "manual" })).status, 401, "single use");
  const status = await fetch(`${base}/api/status`, { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).status.booted, true);

  // a new link comes from the command line, in another process
  const cli = await run(["launch-link"], {}).done;
  assert.equal(cli.code, 0, cli.err);
  const tokenPath = /(\/launch\?token=\S+)/.exec(cli.out)[1];
  const second = await fetch(base + tokenPath, { redirect: "manual" });
  assert.equal(second.status, 302, "a link made by the command line works on the running server");
});

test("main refuses a non-loopback address without OMNI_ALLOW_LAN", async () => {
  const { code, err } = await run([], { OMNI_PORT: "0", OMNI_HOST: "0.0.0.0", OMNI_ALLOW_LAN: "" }).done;
  assert.equal(code, 1);
  assert.match(err, /Refusing to listen on 0\.0\.0\.0.*OMNI_ALLOW_LAN=1/);
});

test("main rejects an unknown command", async () => {
  const { code, err } = await run(["serve-everything"], {}).done;
  assert.equal(code, 2);
  assert.match(err, /Usage/);
});
