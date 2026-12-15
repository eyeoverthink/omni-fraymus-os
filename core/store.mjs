import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { sha256 } from "./util.mjs";

export function resolveHome() {
  if (process.env.OMNI_HOME) return path.resolve(process.env.OMNI_HOME);
  if (process.env.AGENTIC_OS_HOME) return path.resolve(process.env.AGENTIC_OS_HOME);
  if (process.env.NODE_TEST_CONTEXT) {
    throw Error("Tests must set OMNI_HOME (or AGENTIC_OS_HOME) before importing the store");
  }
  return path.resolve(process.cwd(), ".runtime");
}

export const home = resolveHome();
export const blobs = path.join(home, "blobs");
export const logs = path.join(home, "logs");
for (const dir of [home, blobs, logs]) fs.mkdirSync(dir, { recursive: true });

const identityPath = path.join(home, "identity.json");
if (!fs.existsSync(identityPath)) {
  const pair = crypto.generateKeyPairSync("ed25519");
  const body = {
    schema: "agentic-os.identity/1",
    created: new Date().toISOString(),
    publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }),
    privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }),
  };
  fs.writeFileSync(identityPath, JSON.stringify(body, null, 2), { flag: "wx", mode: 0o600 });
}
export const identity = JSON.parse(fs.readFileSync(identityPath, "utf8"));

export const db = new DatabaseSync(path.join(home, "agentic-os.sqlite"));
db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,body TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS processes(id TEXT PRIMARY KEY,agent TEXT NOT NULL,kind TEXT NOT NULL,input TEXT NOT NULL,status TEXT NOT NULL,priority INTEGER NOT NULL,created INTEGER NOT NULL,started INTEGER,finished INTEGER,result TEXT,error TEXT,trace TEXT);
CREATE TABLE IF NOT EXISTS memory(id TEXT PRIMARY KEY,agent TEXT NOT NULL,kind TEXT NOT NULL,content TEXT NOT NULL,hash TEXT NOT NULL,created INTEGER NOT NULL,metadata TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,kind TEXT NOT NULL,name TEXT NOT NULL,version TEXT NOT NULL,hash TEXT NOT NULL,manifest TEXT NOT NULL,signature TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(name,version));
CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,name TEXT NOT NULL,agent TEXT NOT NULL,input_type TEXT NOT NULL,output_type TEXT NOT NULL,chain TEXT NOT NULL,sample TEXT NOT NULL,verification TEXT,created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
`);

export function ensureColumn(table, column, definition) {
  if (!/^[A-Za-z0-9_]+$/.test(table) || !/^[A-Za-z0-9_]+$/.test(column)) throw Error("Invalid migration identifier");
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

ensureColumn("artifacts", "actor", "actor TEXT NOT NULL DEFAULT 'kernel'");

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);

// Things written outside the database during a transaction (the binary mirror)
// register here to be told how the transaction ended.
const afterCommit = new Set();
const afterRollback = new Set();
export function onTransactionEnd({ commit, rollback }) {
  if (commit) afterCommit.add(commit);
  if (rollback) afterRollback.add(rollback);
}

// The database's write lock is the one lock for this home. Every system that
// shares the home takes it before changing the database OR the slab, so two
// systems never write at the same time.
export function tx(fn) {
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    if (/locked|busy/i.test(String(error.message)))
      throw Object.assign(Error("this home is busy: another system held its write lock for longer than this one was willing to wait"), { code: "HOME_BUSY", cause: error });
    throw error;
  }
  let out;
  try {
    out = fn();
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    for (const hook of afterRollback) { try { hook(); } catch { } }
    throw error;
  }
  for (const hook of afterCommit) { try { hook(); } catch { } }
  return out;
}

export const holdsLock = () => db.isTransaction;

// Run under the home's write lock, taking it only if the caller does not hold it.
export function locked(fn) {
  return db.isTransaction ? fn() : tx(fn);
}

export function putBytes(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const hash = sha256(buffer);
  const file = path.join(blobs, hash);
  if (!fs.existsSync(file)) {
    const tmp = file + "." + crypto.randomUUID();
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return hash;
}

export function bytes(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid content hash");
  const data = fs.readFileSync(path.join(blobs, hash));
  if (sha256(data) !== hash) throw Error("Blob integrity failure");
  return data;
}

export function kvGet(key, fallback = null) {
  const row = get("SELECT value FROM kv WHERE key=?", key);
  return row ? JSON.parse(row.value) : fallback;
}
export function kvSet(key, value) {
  run("INSERT OR REPLACE INTO kv VALUES(?,?)", key, JSON.stringify(value));
  return value;
}

export function resourceUsage() {
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    node: process.version,
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    uptime: process.uptime(),
    cpus: os.cpus().length,
    freeMemory: os.freemem(),
    totalMemory: os.totalmem(),
    home,
  };
}
