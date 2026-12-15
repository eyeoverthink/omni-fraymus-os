// identity attack tests — v13 semantics, negative controls mandatory.
// a verifier that only ever says valid is not trustworthy: every positive
// proof here is paired with its attack.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-identity-test-"));

const { fxNumber, ensureAgentKey, agentSign, agentVerify, publicManifest } = await import("../../core/identity.mjs");

test("fx derivation matches the v13 format exactly", () => {
  const id = ensureAgentKey("exec-cio");
  assert.match(id.fx, /^fx-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
  // determinism: same key, same number, every time
  assert.equal(ensureAgentKey("exec-cio").fx, id.fx);
  assert.equal(fxNumber(id.publicKeyHex), id.fx);
});

test("keys persist across calls — identity is durable, not sessional", () => {
  const a = ensureAgentKey("persist-test");
  const b = ensureAgentKey("persist-test");
  assert.equal(a.publicKeyHex, b.publicKeyHex, "same agent must load the same key");
  const c = ensureAgentKey("other-agent");
  assert.notEqual(a.publicKeyHex, c.publicKeyHex, "different agents hold different keys");
});

test("sign and verify roundtrip, with the mandatory negative control", () => {
  ensureAgentKey("signer");
  const payload = { action: "process.submit", ts: 1791999999, nonce: "abc" };
  const signed = agentSign("signer", payload);
  assert.match(signed.fx, /^fx-/);
  const verdict = agentVerify(signed.publicKeyHex, payload, signed.signature, { negativeControl: true });
  assert.equal(verdict.valid, true, "authentic signature must verify");
  assert.equal(verdict.negativeControl.alteredCopyValid, false, "one flipped bit on a copy must fail");
  assert.equal(verdict.trustworthy, true, "positive+negative pair is the proof");
});

test("ATTACK: a key you do not hold cannot be claimed", () => {
  // 'ghost-agent' has no key on this machine — signing must refuse, loudly
  assert.throws(() => agentSign("ghost-agent", { x: 1 }), /cannot be claimed/);
});

test("ATTACK: signature under key A does not verify against key B", () => {
  ensureAgentKey("agent-a");
  ensureAgentKey("agent-b");
  const signed = agentSign("agent-a", { msg: "hello" });
  const wrongKey = ensureAgentKey("agent-b").publicKeyHex;
  const verdict = agentVerify(wrongKey, { msg: "hello" }, signed.signature);
  assert.equal(verdict.valid, false, "wrong key must not validate");
});

test("ATTACK: tampered payload fails verification", () => {
  ensureAgentKey("tamper-victim");
  const signed = agentSign("tamper-victim", { amount: 100, to: "treasury" });
  const tampered = { amount: 1000000, to: "treasury" };
  const verdict = agentVerify(signed.publicKeyHex, tampered, signed.signature);
  assert.equal(verdict.valid, false, "altered arguments must not verify — the payload IS the signature's subject");
});

test("ATTACK: malformed signatures fail closed, not open", () => {
  ensureAgentKey("robustness");
  const signed = agentSign("robustness", { x: 1 });
  const garbage = agentVerify(signed.publicKeyHex, { x: 1 }, "zzzz-not-hex");
  assert.equal(garbage.valid, false);
  const truncated = agentVerify(signed.publicKeyHex, { x: 1 }, signed.signature.slice(0, 32));
  assert.equal(truncated.valid, false);
});

test("public manifest carries no secret material", () => {
  ensureAgentKey("manifest-check");
  const manifest = publicManifest("manifest-check");
  const text = JSON.stringify(manifest);
  assert.equal(text.includes("PRIVATE"), false, "no private key material in the public manifest");
  assert.equal(manifest.identityScheme, "fraymus-v13/agentic-os-port-1");
  assert.match(manifest.fx, /^fx-/);
});
