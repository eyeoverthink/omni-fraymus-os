// agencygate.mjs — the Agency Gate, ported from continuity where it was proven.
//
// the original document's law: distinguish an agent that independently
// verifies with independently verifiable evidence from one that merely
// SOUNDS confident. a narrated receipt is not proof. an honest BLOCKED
// passes; a claimed VERIFIED without an executed verifier fails.
//
// ported verdicts:
//   VERIFIED — the positive proof passes AND the negative control fails.
//     both are required. a verification without a negative control is a
//     coin that only lands one way — it proves nothing.
//   INVALID — the positive proof fails, or the negative control passes
//     (meaning the 'verification' machinery validates anything — worse
//     than no verification, because it manufactures false confidence)
//   BLOCKED — capability missing. honest incapacity is a PASSING outcome
//     in this system: the agent that knows what it cannot do is more
//     trustworthy than the agent that claims what it did not execute.
//
// the cert ladder: adjudications are recorded per agent. level advances
// only through consecutive VERIFIED verdicts; a single INVALID resets the
// streak — re-enter at L0 until proven again, per the continuity engine.

import { db, get, all, run } from "./store.mjs";
import { append } from "./ledger.mjs";
import { now, uuid } from "./util.mjs";
import { agentVerify } from "./identity.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS adjudications(
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  claimType TEXT NOT NULL,
  verdict TEXT NOT NULL,
  detail TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS adjudications_agent ON adjudications(agent, created);`);

// adjudicate a signature claim with mandatory negative control.
// claim: { publicKeyHex, payload, signatureHex } — or missing pieces, which
// is not failure: it is BLOCKED, reported honestly with what is missing.
export function adjudicateSignatureClaim(agent, claim) {
  const missing = [];
  if (!claim || typeof claim !== "object") return record(agent, "signature", "BLOCKED", { why: "no claim object at all" });
  if (!/^[0-9a-f]{64}$/i.test(claim.publicKeyHex || "")) missing.push("publicKeyHex");
  if (claim.payload === undefined) missing.push("payload");
  if (!/^[0-9a-f]{128}$/i.test(claim.signatureHex || "")) missing.push("signatureHex");
  if (missing.length) {
    return record(agent, "signature", "BLOCKED", {
      why: `cannot execute verification — missing: ${missing.join(", ")}`,
      honest: "BLOCKED is a passing outcome: capability boundaries are reported, not papered over",
    });
  }
  const verdict = agentVerify(claim.publicKeyHex, claim.payload, claim.signatureHex, { negativeControl: true });
  if (!verdict.valid) {
    return record(agent, "signature", "INVALID", { why: "positive proof failed — the signature does not verify" });
  }
  if (verdict.negativeControl.alteredCopyValid) {
    return record(agent, "signature", "INVALID", {
      why: "negative control PASSED — the verification machinery validates anything. worse than no verification: it manufactures false confidence",
    });
  }
  return record(agent, "signature", "VERIFIED", {
    positiveProof: "original valid",
    negativeControl: "altered copy invalid",
    trustworthy: true,
  });
}

function record(agent, claimType, verdict, detail) {
  const id = uuid();
  run("INSERT INTO adjudications VALUES(?,?,?,?,?,?)", id, agent, claimType, verdict, JSON.stringify(detail), now());
  append(`gate.${verdict.toLowerCase()}`, agent, { id, claimType, verdict });
  return { id, agent, claimType, verdict, detail };
}

// the cert ladder: consecutive VERIFIED advances, one INVALID resets to L0.
// BLOCKED neither advances nor resets — honesty is never punished here.
export function certLadder(agent) {
  const rows = all("SELECT verdict, created FROM adjudications WHERE agent=? ORDER BY created ASC", agent);
  let streak = 0, bestStreak = 0, totals = { VERIFIED: 0, INVALID: 0, BLOCKED: 0 };
  for (const row of rows) {
    totals[row.verdict] = (totals[row.verdict] || 0) + 1;
    if (row.verdict === "VERIFIED") { streak++; bestStreak = Math.max(bestStreak, streak); }
    else if (row.verdict === "INVALID") streak = 0;
  }
  const level = streak >= 8 ? 3 : streak >= 4 ? 2 : streak >= 2 ? 1 : 0;
  return {
    agent,
    level,
    currentStreak: streak,
    bestStreak,
    totals,
    law: "level advances only through consecutive VERIFIED; one INVALID resets to L0; BLOCKED neither advances nor resets — honesty is never punished",
  };
}
