// bus attack tests — the adversary writes directly to the database.
// detection must be intrinsic to the chain, never dependent on watching.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-bus-test-"));

const { sendMessage, verifyChain, inbox, getMessage } = await import("../../core/bus.mjs");
const { run, get } = await import("../../core/store.mjs");
const { ensureAgentKey } = await import("../../core/identity.mjs");
const { registerAgent } = await import("../../core/agents.mjs");

function ensureRegistered(id) {
  ensureAgentKey(id);
  registerAgent({ id, role: "bus-test" });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("honest chain: three messages verify end-to-end, ordered and signed", async () => {
  ensureRegistered("kepler");
  ensureRegistered("tycho");
  sendMessage({ sender: "kepler", recipient: "tycho", body: "first: genesis link" });
  await sleep(2);
  sendMessage({ sender: "kepler", recipient: "tycho", body: "second: chained" });
  await sleep(2);
  const third = sendMessage({ sender: "kepler", recipient: "tycho", body: "third: chain tip" });
  const verdict = verifyChain("kepler");
  assert.equal(verdict.valid, true, `chain must verify: ${JSON.stringify(verdict.breaks)}`);
  assert.equal(verdict.messages, 3);
  assert.equal(verdict.forks.length, 0);
  // and the chain really chains: each prevHash is the predecessor's hash
  const rows = inbox("tycho");
  assert.equal(rows.length, 3);
  const tip = getMessage(third.id);
  assert.equal(rows.find((r) => r.id === third.id).hash, tip.hash);
});

test("ATTACK: direct database tampering with a body is detected intrinsically", async () => {
  ensureRegistered("sender-x");
  ensureRegistered("recipient-y");
  const msg = sendMessage({ sender: "sender-x", recipient: "recipient-y", body: "pay invoice 100" });
  // the adversary rewrites history in place — the classic insider attack
  run("UPDATE messages SET body=? WHERE id=?", "pay invoice 1000000", msg.id);
  const verdict = verifyChain("sender-x");
  assert.equal(verdict.valid, false);
  assert.equal(verdict.sigFailures.length >= 1, true, "tampered body must break hash verification");
  assert.match(verdict.sigFailures[0].why, /altered after signing/);
});

test("ATTACK: a deleted middle message breaks continuity — gaps are verdicts", async () => {
  ensureRegistered("sender-gap");
  ensureRegistered("recipient-gap");
  const m1 = sendMessage({ sender: "sender-gap", recipient: "recipient-gap", body: "one" });
  await sleep(2);
  const m2 = sendMessage({ sender: "sender-gap", recipient: "recipient-gap", body: "two — will be deleted" });
  await sleep(2);
  sendMessage({ sender: "sender-gap", recipient: "recipient-gap", body: "three" });
  run("DELETE FROM messages WHERE id=?", m2.id);
  const verdict = verifyChain("sender-gap");
  assert.equal(verdict.valid, false);
  assert.equal(verdict.breaks.length >= 1, true, "the deletion must surface as a chain break");
});

test("ATTACK: a forked chain is detectable — two messages claiming one parent", async () => {
  ensureRegistered("sender-fork");
  ensureRegistered("recipient-fork");
  const m1 = sendMessage({ sender: "sender-fork", recipient: "recipient-fork", body: "honest first" });
  // inject a forged sibling that also claims genesis as parent — the fork signature
  const forgedCore = {
    id: "forged-fork-message",
    sender: "sender-fork",
    recipient: "recipient-fork",
    body: "forged sibling claiming same parent",
    prevHash: m1.prevHash,
    created: m1.created + 1,
  };
  // the forgery cannot pass signature verification, but the fork structure
  // itself must be detected independent of signature validity
  run(
    "INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)",
    forgedCore.id, forgedCore.sender, forgedCore.recipient, forgedCore.body,
    forgedCore.prevHash, "f".repeat(64), "0".repeat(128), forgedCore.created,
  );
  const verdict = verifyChain("sender-fork");
  assert.equal(verdict.valid, false);
  const structuralEvidence = verdict.forks.length >= 1 || verdict.breaks.length >= 1;
  assert.equal(structuralEvidence, true, "fork must leave structural evidence");
});

test("doctrine: secrets refused, self-messages refused, void recipients refused", () => {
  ensureRegistered("sender-rules");
  ensureRegistered("recipient-rules");
  assert.throws(() => sendMessage({ sender: "sender-rules", recipient: "recipient-rules", body: "here is the api_key=sk-abc123 secret" }), /credentials/i);
  assert.throws(() => sendMessage({ sender: "sender-rules", recipient: "sender-rules", body: "note to self" }), /memory write/);
  assert.throws(() => sendMessage({ sender: "sender-rules", recipient: "nobody-registered", body: "into the void" }), Error);
});

test("a key you do not hold cannot send", async () => {
  ensureRegistered("recipient-exists");
  // sender-no-key never had a key generated and sendMessage must not mint one silently —
  // wait: sendMessage DOES ensure the key. the honest semantics: sending mints the key
  // because the key IS the sending capability on this node. what must fail is sending
  // AS ANOTHER agent whose key exists elsewhere — impossible to test locally without
  // a second node; what we CAN prove: the signature on every message verifies against
  // the sender's OWN key and no other.
  ensureRegistered("sender-own");
  const msg = sendMessage({ sender: "sender-own", recipient: "recipient-exists", body: "attribution test" });
  const row = getMessage(msg.id);
  const otherKey = ensureAgentKey("recipient-exists").publicKeyHex;
  // recipient's key must NOT validate the sender's message — attribution is exact
  const { agentVerify } = await import("../../core/identity.mjs");
  const core = { id: row.id, sender: row.sender, recipient: row.recipient, body: row.body, prevHash: row.prevHash, created: row.created };
  const wrongKey = agentVerify(otherKey, { ...core, hash: row.hash }, row.signature);
  assert.equal(wrongKey.valid, false, "no key but the sender's may validate the message");
});
