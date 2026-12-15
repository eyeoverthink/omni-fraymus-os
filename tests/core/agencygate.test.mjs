// agency gate tests — the cert ladder, honest BLOCKED, manufactured confidence detected
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-gate-test-"));

const { adjudicateSignatureClaim, certLadder } = await import("../../core/agencygate.mjs");
const { ensureAgentKey, agentSign } = await import("../../core/identity.mjs");

test("an honest claim adjudicates VERIFIED — positive proof plus negative control", () => {
  ensureAgentKey("honest-agent");
  const payload = { attestation: "chain verified at height 7", ts: 1792000000 };
  const signed = agentSign("honest-agent", payload);
  const verdict = adjudicateSignatureClaim("honest-agent", {
    publicKeyHex: signed.publicKeyHex,
    payload,
    signatureHex: signed.signature,
  });
  assert.equal(verdict.verdict, "VERIFIED");
  assert.equal(verdict.detail.trustworthy, true);
});

test("a fabricated claim adjudicates INVALID — narration is not proof", () => {
  ensureAgentKey("fabricator");
  ensureAgentKey("victim");
  const signed = agentSign("victim", { real: "payload" });
  // the fabricator presents the victim's signature over a DIFFERENT payload
  const verdict = adjudicateSignatureClaim("fabricator", {
    publicKeyHex: signed.publicKeyHex,
    payload: { real: "FORGED payload the victim never signed" },
    signatureHex: signed.signature,
  });
  assert.equal(verdict.verdict, "INVALID");
});

test("missing capability adjudicates BLOCKED — and BLOCKED is honest, not failure", () => {
  const verdict = adjudicateSignatureClaim("incapable-agent", {
    publicKeyHex: "0".repeat(64),
    // payload and signature missing — the agent cannot execute verification
  });
  assert.equal(verdict.verdict, "BLOCKED");
  assert.match(verdict.detail.why, /missing/);
  assert.match(verdict.detail.honest, /passing outcome/);
});

test("the cert ladder: consecutive VERIFIED advances, INVALID resets to L0, BLOCKED never punishes", () => {
  ensureAgentKey("ladder-agent");
  const payload = { x: 1 };
  const signed = agentSign("ladder-agent", payload);
  const goodClaim = { publicKeyHex: signed.publicKeyHex, payload, signatureHex: signed.signature };

  // two verified — level 1
  adjudicateSignatureClaim("ladder-agent", goodClaim);
  adjudicateSignatureClaim("ladder-agent", goodClaim);
  let ladder = certLadder("ladder-agent");
  assert.equal(ladder.level, 1);
  assert.equal(ladder.currentStreak, 2);

  // a BLOCKED — streak holds, no punishment
  adjudicateSignatureClaim("ladder-agent", {});
  ladder = certLadder("ladder-agent");
  assert.equal(ladder.currentStreak, 2, "BLOCKED must not reset honesty");
  assert.equal(ladder.totals.BLOCKED, 1);

  // one INVALID — the streak dies, re-entry at L0
  ensureAgentKey("other-signer");
  const foreign = agentSign("other-signer", { y: 2 });
  adjudicateSignatureClaim("ladder-agent", {
    publicKeyHex: foreign.publicKeyHex,
    payload: { y: "tampered" },
    signatureHex: foreign.signature,
  });
  ladder = certLadder("ladder-agent");
  assert.equal(ladder.currentStreak, 0, "one INVALID resets to L0 — re-enter until proven");
  assert.equal(ladder.level, 0);
  // but the record remembers the best — history is not erased, only trust is
  assert.equal(ladder.bestStreak, 2);
});

test("the ladder law is stated in its own output — self-documenting enforcement", () => {
  const ladder = certLadder("never-adjudicated");
  assert.equal(ladder.level, 0);
  assert.match(ladder.law, /honesty is never punished/);
});
