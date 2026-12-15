import { all, db, get, run } from "./store.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, now, redactSecrets, sha256, uuid } from "./util.mjs";

try {
  db.exec("ALTER TABLE memory ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
} catch {
  // Existing databases already have the column.
}

const cleanContent = (content) => {
  if (typeof content !== "string" || !content.trim()) throw Error("Memory content required");
  if (Buffer.byteLength(content) > 32 * 1024) throw Error("Memory content exceeds 32 KB");
  const redacted = redactSecrets(content);
  if (redacted === "[credential withheld]") throw Error("Memory content appears to contain credentials; refusing to store it");
  return content;
};

export function remember({ agent = "kernel", kind = "note", content, metadata = {} }) {
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(agent)) throw Error("Invalid memory agent");
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(kind)) throw Error("Invalid memory kind");
  const body = cleanContent(content);
  if (Buffer.byteLength(canonical(metadata ?? {})) > 8192) throw Error("Memory metadata too large");
  assertNoSecrets(metadata, "Memory metadata");
  const id = uuid();
  const created = now();
  const hash = sha256(canonical({ agent, kind, content: body, metadata, created }));
  run("INSERT INTO memory VALUES(?,?,?,?,?,?,?)", id, agent, kind, body, hash, created, canonical(metadata ?? {}));
  append("memory.write", agent, { id, kind, hash, metadata });
  return { id, agent, kind, content: body, hash, created, metadata };
}

const rowOut = (row) => ({ ...row, metadata: row.metadata ? JSON.parse(row.metadata) : {} });

export function listMemory({ agent = "", kind = "", limit = 100 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  return all(
    `SELECT * FROM memory WHERE (?='' OR agent=?) AND (?='' OR kind=?) ORDER BY created DESC LIMIT ?`,
    agent,
    agent,
    kind,
    kind,
    limit,
  ).map(rowOut);
}

export function searchMemory({ query, agent = "", limit = 50 } = {}) {
  if (typeof query !== "string" || !query.trim()) throw Error("Memory query required");
  limit = Math.max(1, Math.min(200, Number(limit) || 50));
  const needle = `%${query.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  return all(
    `SELECT * FROM memory WHERE content LIKE ? ESCAPE '\\' AND (?='' OR agent=?) ORDER BY created DESC LIMIT ?`,
    needle,
    agent,
    agent,
    limit,
  ).map(rowOut);
}

export function getMemory(id) {
  const row = get("SELECT * FROM memory WHERE id=?", id);
  return row ? rowOut(row) : null;
}
