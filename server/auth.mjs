// Owner authentication for the HTTP server.
//
//  - The owner key: 32 random bytes (hex) in <home>/owner.key, mode 0600,
//    created at first start. It is the HMAC key under which every launch
//    token, session id and agent token is stored, so the database alone never
//    holds anything that can be presented back to the server.
//  - Launch links: `/launch?token=<random>`, single use, valid 10 minutes.
//    They are made from the command line only (server/main.mjs launch-link);
//    no HTTP route creates one.
//  - Sessions: a random id in a cookie (HttpOnly, SameSite=Strict, Path=/);
//    stored hashed. Over HTTPS the cookie is `__Host-omni_session` (Secure, no
//    Domain: the browser binds it to this exact host). Over loopback HTTP it is
//    `omni_session`; see the limit noted at sessionCookieName below.
//  - Agent tokens: scoped bearer tokens for outside agents on /mcp, each bound
//    to one registered agent, stored hashed, revocable. They can never decide
//    approvals: the routes that do are owner-session only.
//
// Tables live in the core database, so a launch link made by the command line
// in another process is seen by the running server.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { db, get, all, run, home as coreHome } from "../core/store.mjs";

export const SESSION_COOKIE = "omni_session";
export const SECURE_SESSION_COOKIE = "__Host-omni_session";
export const LAUNCH_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

db.exec(`CREATE TABLE IF NOT EXISTS owner_launch(
  hash TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER
);
CREATE TABLE IF NOT EXISTS owner_sessions(
  hash TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL, lastSeen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_tokens(
  id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, label TEXT NOT NULL,
  created INTEGER NOT NULL, lastUsed INTEGER, revoked INTEGER
);`);

/** Read the owner key, creating it (0600) at first start. */
export function ensureOwnerKey(home = coreHome) {
  const file = path.join(home, "owner.key");
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, crypto.randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error; // another process made it first
    }
  }
  const key = fs.readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error(`${file} is not a 32-byte hex owner key; remove it to make a new one (every session and agent token is then invalid)`);
  return key;
}

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

export function createAuth({ home = coreHome, now = Date.now } = {}) {
  const ownerKey = ensureOwnerKey(home);
  const hash = (value) => crypto.createHmac("sha256", Buffer.from(ownerKey, "hex")).update(String(value)).digest("hex");

  return {
    ownerKeyPath: path.join(home, "owner.key"),
    hash,

    /** A new one-time launch link (path and query only). Command line only. */
    launchUrl() {
      const token = randomToken();
      const t = now();
      run("DELETE FROM owner_launch WHERE expires<?", t - LAUNCH_TTL_MS);
      run("INSERT INTO owner_launch VALUES(?,?,?,NULL)", hash(token), t, t + LAUNCH_TTL_MS);
      return `/launch?token=${token}`;
    },

    /** Spend a launch token. Returns a new session id, or null. */
    consumeLaunch(token) {
      if (typeof token !== "string" || !token || token.length > 200) return null;
      const t = now();
      // single use is one atomic update: two visits cannot both pass
      const res = run("UPDATE owner_launch SET used=? WHERE hash=? AND used IS NULL AND expires>?", t, hash(token), t);
      if (Number(res.changes) !== 1) return null;
      const session = randomToken();
      run("INSERT INTO owner_sessions VALUES(?,?,?,?)", hash(session), t, t + SESSION_TTL_MS, t);
      return session;
    },

    sessionValid(session) {
      if (typeof session !== "string" || !session || session.length > 200) return false;
      const t = now();
      const row = get("SELECT expires, lastSeen FROM owner_sessions WHERE hash=?", hash(session));
      if (!row || row.expires <= t) return false;
      if (t - row.lastSeen > 60_000) run("UPDATE owner_sessions SET lastSeen=? WHERE hash=?", t, hash(session));
      return true;
    },

    endSession(session) {
      if (typeof session !== "string" || !session) return false;
      return Number(run("DELETE FROM owner_sessions WHERE hash=?", hash(session)).changes) > 0;
    },

    /** A scoped token for one agent. The token itself is returned once, here. */
    createAgentToken({ agent, label = "" }) {
      const token = `omni_at_${randomToken()}`;
      const row = { id: crypto.randomUUID(), agent, label: String(label).slice(0, 200), created: now(), lastUsed: null, revoked: null };
      run("INSERT INTO agent_tokens VALUES(?,?,?,?,?,NULL,NULL)", row.id, hash(token), row.agent, row.label, row.created);
      return { ...row, token };
    },

    listAgentTokens() {
      return all("SELECT id, agent, label, created, lastUsed, revoked FROM agent_tokens ORDER BY created DESC");
    },

    revokeAgentToken(id) {
      return Number(run("UPDATE agent_tokens SET revoked=? WHERE id=? AND revoked IS NULL", now(), id).changes) > 0;
    },

    /** The agent a bearer token acts as, or null when it is unknown or revoked. */
    agentForToken(token) {
      if (typeof token !== "string" || !token.startsWith("omni_at_") || token.length > 200) return null;
      const row = get("SELECT id, agent, revoked FROM agent_tokens WHERE hash=?", hash(token));
      if (!row || row.revoked) return null;
      run("UPDATE agent_tokens SET lastUsed=? WHERE id=?", now(), row.id);
      return { tokenId: row.id, agent: row.agent };
    },
  };
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name || name in out) continue;
    try { out[name] = decodeURIComponent(part.slice(index + 1).trim()); } catch { out[name] = ""; }
  }
  return out;
}

/**
 * The session cookie's name. Over HTTPS, the `__Host-` prefix makes the browser
 * refuse the cookie unless it is Secure, has Path=/ and no Domain, so no other
 * host can set or shadow it.
 *
 * Limit: over plain HTTP on loopback there is no such prefix to use, and
 * cookies are not port-scoped: another local server on another port of the same
 * host name (localhost or 127.0.0.1) receives `omni_session` too, and could
 * replay it here. The README states this limit; serve over HTTPS, or run no
 * untrusted local web server, if that matters.
 */
export function sessionCookieName(secure = false) {
  return secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

/** The session id the request carries, under the name its scheme uses. */
export function sessionFromRequest(req) {
  return parseCookies(req.headers.cookie)[sessionCookieName(Boolean(req.socket?.encrypted))];
}

export function sessionCookie(value, { secure = false, maxAgeS = SESSION_TTL_MS / 1000 } = {}) {
  return `${sessionCookieName(secure)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie({ secure = false } = {}) {
  return `${sessionCookieName(secure)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
}
