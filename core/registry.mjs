import crypto from "node:crypto";
import { all, get, run, identity } from "./store.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, now, sha256 } from "./util.mjs";

function validateArtifact(input) {
  if (!input || typeof input !== "object") throw Error("Artifact object required");
  for (const key of ["kind", "name", "version"]) {
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(input[key] || "")) throw Error(`Invalid artifact ${key}`);
  }
  if (!input.manifest || typeof input.manifest !== "object" || Array.isArray(input.manifest))
    throw Error("Artifact manifest object required");
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(input.actor || "kernel")) throw Error("Invalid artifact actor");
  assertNoSecrets(input.manifest, "Artifact manifest");
  const manifestText = canonical(input.manifest);
  if (Buffer.byteLength(manifestText) > 128 * 1024) throw Error("Artifact manifest exceeds 128 KB");
  return {
    kind: input.kind,
    name: input.name,
    version: input.version,
    manifest: input.manifest,
    status: input.status || "active",
    actor: input.actor || "kernel",
  };
}

function signHash(hash) {
  return crypto.sign(null, Buffer.from(hash, "utf8"), identity.privateKeyPem).toString("base64");
}

export function registerArtifact(input) {
  const artifact = validateArtifact(input);
  const hash = sha256(canonical({
    kind: artifact.kind,
    name: artifact.name,
    version: artifact.version,
    manifest: artifact.manifest,
  }));
  const signature = signHash(hash);
  const id = `${artifact.kind}:${artifact.name}@${artifact.version}`;
  const created = now();
  try {
    run(
      "INSERT INTO artifacts(id,kind,name,version,hash,manifest,signature,status,created,actor) VALUES(?,?,?,?,?,?,?,?,?,?)",
      id,
      artifact.kind,
      artifact.name,
      artifact.version,
      hash,
      canonical(artifact.manifest),
      signature,
      artifact.status,
      created,
      artifact.actor,
    );
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) throw Error(`Artifact already registered: ${id}`);
    throw error;
  }
  append("artifact.register", artifact.actor, { id, kind: artifact.kind, hash, status: artifact.status });
  return { id, ...artifact, hash, signature, created };
}

const rowOut = (row) => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  version: row.version,
  hash: row.hash,
  manifest: JSON.parse(row.manifest),
  signature: row.signature,
  status: row.status,
  actor: row.actor,
  created: row.created,
});

export function listArtifacts({ kind = "", name = "", limit = 100 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  return all(
    `SELECT * FROM artifacts WHERE (?='' OR kind=?) AND (?='' OR name=?) ORDER BY created DESC LIMIT ?`,
    kind,
    kind,
    name,
    name,
    limit,
  ).map(rowOut);
}

export function getArtifact(name, version = "") {
  const row = version
    ? get("SELECT * FROM artifacts WHERE name=? AND version=?", name, version)
    : get("SELECT * FROM artifacts WHERE name=? ORDER BY created DESC LIMIT 1", name);
  return row ? rowOut(row) : null;
}

export function verifyArtifact(name, version = "") {
  const artifact = getArtifact(name, version);
  if (!artifact) return { ok: false, error: "artifact not found", name, version };
  const hash = sha256(canonical({
    kind: artifact.kind,
    name: artifact.name,
    version: artifact.version,
    manifest: artifact.manifest,
  }));
  const signatureOk = crypto.verify(
    null,
    Buffer.from(hash, "utf8"),
    identity.publicKeyPem,
    Buffer.from(artifact.signature, "base64"),
  );
  return {
    ok: hash === artifact.hash && signatureOk,
    id: artifact.id,
    hashOk: hash === artifact.hash,
    signatureOk,
    hash,
    storedHash: artifact.hash,
    // The signature is over kind, name, version and manifest. These stored
    // columns are outside it: changing one does not fail verification.
    notCovered: ["status", "actor", "created"],
  };
}
