import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { freshHome, fakeRuntime, start, login, client } from "./helpers.mjs";

const home = freshHome("auth");
process.env.OMNI_HOME = home;

const { createServer, ROUTES } = await import("../../server/app.mjs");
const { createAuth, sessionCookie, clearSessionCookie, sessionCookieName, LAUNCH_TTL_MS, SESSION_TTL_MS } = await import("../../server/auth.mjs");
const { all } = await import("../../core/store.mjs");
const { bootKernel } = await import("../../core/boot.mjs");
bootKernel();

let clock = Date.now();
const { server, base } = await start(createServer, { runtime: fakeRuntime(), settings: {}, home, now: () => clock });
test.after(() => server.shutdown());

const sample = (p) => p.replace(/:[a-z]+/g, "x");

test("the owner key is 32 random bytes in hex, in <home>/owner.key, owner-only", () => {
  const file = path.join(home, "owner.key");
  const key = fs.readFileSync(file, "utf8").trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // a second start reads the same key instead of making another
  createAuth({ home });
  assert.equal(fs.readFileSync(file, "utf8").trim(), key);
});

test("no route answers without a session: every API route 401, pages redirect", async () => {
  assert.ok(ROUTES.length >= 30, `route table has ${ROUTES.length} entries`);
  const anon = client(base);
  for (const r of ROUTES) {
    const res = await anon.request(r.method, sample(r.path), r.method === "GET" ? undefined : {});
    assert.equal(res.status, 401, `${r.method} ${r.path} answered ${res.status}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, "auth/session-required");
  }
  // unknown API paths do not reveal whether they exist
  assert.equal((await anon.get("/api/nothing-here")).status, 401);
  for (const page of ["/", "/index.html", "/app.js", "/styles.css", "/anything"]) {
    const res = await anon.get(page);
    assert.equal(res.status, 302, page);
    assert.equal(res.headers.get("location"), "/launch");
  }
  const landing = await anon.get("/launch");
  assert.equal(landing.status, 401);
  assert.match(landing.text, /launch link printed in the terminal/);
  // a made-up or stale cookie is no session
  assert.equal((await client(base, "omni_session=forged").get("/api/status")).status, 401);
  assert.equal((await anon.get("/health")).status, 200);
});

test("the launch link is single use and sets an HttpOnly, SameSite=Strict cookie", async () => {
  const link = server.auth.launchUrl();
  assert.match(link, /^\/launch\?token=[A-Za-z0-9_-]{40,}$/);
  const first = await fetch(base + link, { redirect: "manual" });
  assert.equal(first.status, 302);
  assert.equal(first.headers.get("location"), "/");
  const cookie = first.headers.get("set-cookie");
  assert.match(cookie, /^omni_session=[A-Za-z0-9_-]{40,};/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Strict/);
  assert.match(cookie, /; Path=\//);
  assert.doesNotMatch(cookie, /Secure/, "plain HTTP: no Secure flag");
  assert.match(sessionCookie("abc", { secure: true }), /; Secure$/, "HTTPS requests get Secure");

  const again = await fetch(base + link, { redirect: "manual" });
  assert.equal(again.status, 401, "the same link a second time");
  assert.equal(again.headers.get("set-cookie"), null);
  assert.match(await again.text(), /already been used or has expired/);

  const session = cookie.split(";")[0];
  assert.equal((await client(base, session).get("/api/status")).status, 200);

  // sessions are stored hashed: the cookie value is nowhere in the database
  const value = session.split("=")[1];
  const rows = all("SELECT hash FROM owner_sessions");
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((row) => row.hash !== value));
  assert.ok(rows.some((row) => row.hash === server.auth.hash(value)));
  const launches = all("SELECT hash FROM owner_launch");
  assert.ok(launches.every((row) => !link.includes(row.hash)));
});

test("the launch link expires after 10 minutes", async () => {
  const fresh = server.auth.launchUrl();
  const stale = server.auth.launchUrl();
  clock += LAUNCH_TTL_MS - 1000;
  assert.equal((await fetch(base + fresh, { redirect: "manual" })).status, 302, "still valid just before ten minutes");
  clock += 2000;
  assert.equal((await fetch(base + stale, { redirect: "manual" })).status, 401, "refused just after ten minutes");

  // and at the module level, with its own clock
  let t = 1_000_000;
  const auth = createAuth({ home, now: () => t });
  const link = auth.launchUrl().split("token=")[1];
  t += LAUNCH_TTL_MS;
  assert.equal(auth.consumeLaunch(link), null);
});

test("no HTTP route makes a launch link", async () => {
  assert.ok(ROUTES.every((r) => !/launch/.test(r.path)));
  const owner = client(base, await login(server, base));
  for (const url of ["/api/launch", "/api/launch-link", "/launch"]) {
    const res = await owner.post(url, {});
    assert.ok([404, 405].includes(res.status), `${url} answered ${res.status}`);
  }
});

test("POST, PUT and DELETE need an Origin or Referer matching the Host", async () => {
  const cookie = await login(server, base);
  const owner = client(base, cookie);
  const cases = [
    ["POST", "/api/grants", { key: "tool:memory_write", agent: "concierge" }],
    ["PUT", "/api/settings", { kiwix: { baseUrl: "http://127.0.0.1:8090" } }],
    ["DELETE", "/api/grants", { key: "tool:memory_write", agent: "concierge" }],
    ["POST", "/api/logout", {}],
  ];
  for (const [method, url, body] of cases) {
    const bare = await fetch(base + url, { method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(bare.status, 403, `${method} ${url} without Origin or Referer`);
    assert.equal((await bare.json()).error.code, "http/origin-refused");
    const foreign = await owner.request(method, url, body, { origin: "http://evil.example" });
    assert.equal(foreign.status, 403, `${method} ${url} from another origin`);
    const otherPort = await owner.request(method, url, body, { origin: "http://127.0.0.1:1" });
    assert.equal(otherPort.status, 403, `${method} ${url} from another port`);
    const nullOrigin = await owner.request(method, url, body, { origin: "null" });
    assert.equal(nullOrigin.status, 403, `${method} ${url} with Origin: null`);
  }
  // a matching Referer is accepted when Origin is absent
  const viaReferer = await fetch(base + "/api/settings", { method: "PUT", headers: { cookie, "content-type": "application/json", referer: `${base}/` }, body: "{}" });
  assert.equal(viaReferer.status, 200);
  for (const [method, url, body] of cases) {
    const ok = await owner.request(method, url, body);
    assert.ok(ok.status < 300, `${method} ${url} with a matching Origin answered ${ok.status}`);
  }
  // the last case logged out: the session is gone
  assert.equal((await owner.get("/api/status")).status, 401);
});

test("a loopback server refuses requests addressed to other host names", async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: "/health", headers: { host: "attacker.example" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 421);
});

test("the Host must be exactly a loopback name with this server's port", async () => {
  const port = server.address().port;
  const send = (host) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/health", headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `127.0.0.2:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) assert.equal(await send(host), 200, host);
  for (const host of [`evil.localhost:${port}`, `a.b.localhost:${port}`, `localhost.evil.example:${port}`, `127.0.0.1:${port + 1}`, "localhost", `[::2]:${port}`, `127.0.0.1.nip.io:${port}`, `0x7f000001:${port}`, `127.1:${port}`, `[::ffff:127.0.0.1]:${port}`]) {
    assert.equal(await send(host), 421, JSON.stringify(host));
  }
});

test("an expired session is refused", async () => {
  const owner = client(base, await login(server, base));
  assert.equal((await owner.get("/api/status")).status, 200);
  clock += SESSION_TTL_MS - 60_000;
  assert.equal((await owner.get("/api/status")).status, 200, "still valid a minute before it expires");
  clock += 120_000;
  const expired = await owner.get("/api/status");
  assert.equal(expired.status, 401, "refused a minute after");
  assert.equal(expired.body.error.code, "auth/session-required");
  assert.equal((await owner.get("/")).status, 302);
  // and at the module level, with its own clock
  let t = 5_000_000;
  const auth = createAuth({ home, now: () => t });
  const session = auth.consumeLaunch(auth.launchUrl().split("token=")[1]);
  assert.equal(auth.sessionValid(session), true);
  t += SESSION_TTL_MS;
  assert.equal(auth.sessionValid(session), false);
});

test("the session cookie is __Host-omni_session over HTTPS, omni_session over loopback HTTP", () => {
  assert.equal(sessionCookieName(true), "__Host-omni_session");
  assert.equal(sessionCookieName(false), "omni_session");
  const secure = sessionCookie("abc", { secure: true });
  assert.match(secure, /^__Host-omni_session=abc; HttpOnly; SameSite=Strict; Path=\/;.*; Secure$/);
  assert.doesNotMatch(secure, /Domain=/i, "a __Host- cookie has no Domain");
  assert.match(sessionCookie("abc"), /^omni_session=abc;/);
  assert.match(clearSessionCookie({ secure: true }), /^__Host-omni_session=;.*Max-Age=0.*; Secure$/);
});

test("logout ends the session", async () => {
  const owner = client(base, await login(server, base));
  const out = await owner.post("/api/logout", {});
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie"), /omni_session=;.*Max-Age=0/);
  assert.equal((await owner.get("/api/status")).status, 401);
});
