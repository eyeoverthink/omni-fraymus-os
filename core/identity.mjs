// identity.mjs — per-agent Ed25519 identity, ported from Fraymus v13.
//
// the protocol law, harvested from continuity where it was proven in anger:
//   - identity IS a keypair, not a name. the fx- number is derived from the
//     public key: 'fx-' + first 16 hex of sha256(public), grouped 4-4-4-4.
//   - a key you do not hold cannot be claimed. names are labels; keys are
//     identities. this exists because a hallucinated identity once caused a
//     real failure — the response was a protocol, not a patch.
//   - a verifier that only ever says "valid" is not trustworthy: verification
//     here carries a mandatory negative control option, per fraynix_verify.py.
//
// keys live in .runtime/keys/ with mode 0600 and are never committed.
// the private key never leaves this module in plaintext API results:
// callers receive public material and signatures, not secrets.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { home } from "./store.mjs";
import { sha256, canonical } from "./util.mjs";

const keysDir = path.join(home, "keys");
fs.mkdirSync(keysDir, { recursive: true });

const validAgent = /^[A-Za-z0-9_.:-]{1,100}$/;

// the v13 derivation, exactly: first 16 hex of sha256(public), grouped 4-4-4-4
export function fxNumber(publicKeyHex) {
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex || "")) throw Error("fx derivation requires a 32-byte public key hex");
  const digest = sha256(Buffer.from(publicKeyHex, "hex")).slice(0, 16).toLowerCase();
  return `fx-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}`;
}

function keyPath(agentId) {
  if (!validAgent.test(agentId || "")) throw Error("Invalid agent id for identity");
  return path.join(keysDir, `${agentId}.json`);
}

function publicHexFromPem(pem) {
  const key = crypto.createPublicKey(pem);
  return key.export({ format: "der", type: "spki" }).toString("hex");
}

// generate-or-load, same durability pattern as the node identity:
// write-once, 0600, crash-safe through the filesystem.
export function ensureAgentKey(agentId) {
  const fp = keyPath(agentId);
  if (!fs.existsSync(fp)) {
    const pair = crypto.generateKeyPairSync("ed25519");
    const body = {
      schema: "agentic-os.agent-key/1",
      agent: agentId,
      created: new Date().toISOString(),
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }),
      privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }),
    };
    fs.writeFileSync(fp, JSON.stringify(body, null, 2), { flag: "wx", mode: 0o600 });
  }
  const stored = JSON.parse(fs.readFileSync(fp, "utf8"));
  const pubDer = crypto.createPublicKey(stored.publicKeyPem).export({ format: "der", type: "spki" });
  // ed25519 spki der: 12-byte prefix + 32-byte key — the v13 public is the raw key
  const rawPub = pubDer.subarray(pubDer.length - 32).toString("hex");
  return {
    agent: agentId,
    fx: fxNumber(rawPub),
    publicKeyHex: rawPub,
    publicKeyPem: stored.publicKeyPem,
    created: stored.created,
  };
}

export function agentPublicIdentity(agentId) {
  const fp = keyPath(agentId);
  if (!fs.existsSync(fp)) return null;
  return ensureAgentKey(agentId);
}

// sign a canonical payload with the agent's key. the payload is canonicalized
// exactly once — signatures bind bytes, and canonical bytes are the only
// bytes two parties can agree on independently.
export function agentSign(agentId, payload) {
  const fp = keyPath(agentId);
  if (!fs.existsSync(fp)) throw Error(`No key held for ${agentId} — a key you do not hold cannot be claimed`);
  const stored = JSON.parse(fs.readFileSync(fp, "utf8"));
  const bytes = Buffer.from(canonical(payload), "utf8");
  const sig = crypto.sign(null, bytes, crypto.createPrivateKey(stored.privateKeyPem));
  const pub = ensureAgentKey(agentId);
  return {
    fx: pub.fx,
    publicKeyHex: pub.publicKeyHex,
    signature: sig.toString("hex"),
    payloadHash: sha256(bytes),
  };
}

// verify a signature against a public key. negativeControl: when true, the
// verifier ALSO flips one bit of a COPY and requires the altered copy to fail.
// the positive+negative pair is the proof — a verifier that only ever says
// valid is not trustworthy (fraynix_verify.py, ported faithfully).
export function agentVerify(publicKeyHex, payload, signatureHex, { negativeControl = false } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex || "")) throw Error("verify requires a 32-byte public key hex");
  if (!/^[0-9a-f]{128}$/i.test(signatureHex || "")) return { valid: false, error: "malformed signature" };
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex"); // ed25519 spki der prefix
  const der = Buffer.concat([spkiPrefix, Buffer.from(publicKeyHex, "hex")]);
  const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  const bytes = Buffer.from(canonical(payload), "utf8");
  const sig = Buffer.from(signatureHex, "hex");
  const valid = crypto.verify(null, bytes, key, sig);
  const out = { valid, fx: fxNumber(publicKeyHex) };
  if (negativeControl) {
    const altered = Buffer.from(bytes);
    altered[altered.length - 1] = altered[altered.length - 1] ^ 1; // one bit, on a COPY — original untouched
    const alteredValid = crypto.verify(null, altered, key, sig);
    out.negativeControl = { alteredCopyValid: alteredValid, passes: valid && !alteredValid };
    out.trustworthy = valid && !alteredValid;
  }
  return out;
}

// the public manifest fragment: what an agent card or registry entry carries.
// public material only — this is what can leave the machine.
export function publicManifest(agentId) {
  const id = ensureAgentKey(agentId);
  return {
    fx: id.fx,
    publicKeyHex: id.publicKeyHex,
    keyCreated: id.created,
    identityScheme: "fraymus-v13/agentic-os-port-1",
  };
}
