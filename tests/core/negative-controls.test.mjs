// negative-controls.test.mjs — a verifier is only worth trusting if it has
// been seen to REJECT. For each verifier: the clean record passes, a copy with
// one character changed fails, and putting the character back passes again.
//
// (identity.mjs and agencygate.mjs already hold themselves to this; the
// binary log's control is in log-truth.test.mjs. These are the remaining
// verifiers: the logical ledger and the artifact registry.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-negctl-test-"));

const { append, verify } = await import("../../core/ledger.mjs");
const { registerArtifact, verifyArtifact } = await import("../../core/registry.mjs");
const { get, run } = await import("../../core/store.mjs");

// change one character of a stored text value, keeping its length and alphabet
function nudge(value) {
  const text = String(value);
  const i = Math.floor(text.length / 2);
  const swap = { 0: "1", a: "b", A: "B" };
  const c = text[i];
  const d = swap[c] ?? (/[0-9]/.test(c) ? "0" : /[a-z]/.test(c) ? "a" : /[A-Z]/.test(c) ? "A" : "x");
  return text.slice(0, i) + d + text.slice(i + 1);
}

test("ledger: every column of a committed row is covered", () => {
  for (let i = 0; i < 5; i++) append("test.row", "operator", { i, note: "negative control" });
  assert.equal(verify().ok, true);
  const row = get("SELECT * FROM ledger WHERE seq=3");
  for (const column of ["at", "kind", "actor", "payloadHash", "payload", "prev", "hash", "signature"]) {
    run(`UPDATE ledger SET ${column}=? WHERE seq=3`, nudge(row[column]));
    const bad = verify();
    assert.equal(bad.ok, false, `a changed ${column} must fail verification`);
    assert.ok(bad.errors.some((e) => e.seq === 3 || e.seq === 4), `${column}: the error names the row`);
    run(`UPDATE ledger SET ${column}=? WHERE seq=3`, row[column]);
    assert.equal(verify().ok, true, `${column}: restored`);
  }
});

test("ledger: a row removed from the middle, or two rows swapped, fails", () => {
  const row = get("SELECT * FROM ledger WHERE seq=3");
  run("DELETE FROM ledger WHERE seq=3");
  assert.equal(verify().ok, false, "a missing row");
  run("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)", row.seq, row.at, row.kind, row.actor, row.payloadHash, row.payload, row.prev, row.hash, row.signature);
  assert.equal(verify().ok, true);

  run("UPDATE ledger SET seq=-1 WHERE seq=3");
  run("UPDATE ledger SET seq=3 WHERE seq=4");
  run("UPDATE ledger SET seq=4 WHERE seq=-1");
  assert.equal(verify().ok, false, "two rows swapped");
  run("UPDATE ledger SET seq=-1 WHERE seq=3");
  run("UPDATE ledger SET seq=3 WHERE seq=4");
  run("UPDATE ledger SET seq=4 WHERE seq=-1");
  assert.equal(verify().ok, true);
});

test("ledger: what verification cannot see is stated, not implied", () => {
  // Removing rows from the END leaves a shorter chain that is still valid.
  // Nothing inside the system can detect that; it needs a tip published
  // somewhere else. The verifier must say so in its own output.
  const result = verify();
  assert.ok(Array.isArray(result.notCovered), "verify() lists what it does not cover");
  assert.ok(result.notCovered.some((line) => /end|truncat/i.test(line)));
});

test("artifact: every signed column is covered", () => {
  registerArtifact({ kind: "component", name: "negctl-thing", version: "1.0.0", manifest: { purpose: "negative control", steps: ["a", "b"] }, actor: "operator" });
  assert.equal(verifyArtifact("negctl-thing", "1.0.0").ok, true);
  const row = get("SELECT * FROM artifacts WHERE name='negctl-thing'");
  for (const column of ["kind", "manifest", "hash", "signature"]) {
    run(`UPDATE artifacts SET ${column}=? WHERE id=?`, nudge(row[column]), row.id);
    assert.equal(verifyArtifact("negctl-thing", "1.0.0").ok, false, `a changed ${column} must fail verification`);
    run(`UPDATE artifacts SET ${column}=? WHERE id=?`, row[column], row.id);
    assert.equal(verifyArtifact("negctl-thing", "1.0.0").ok, true, `${column}: restored`);
  }
});

test("artifact: the columns the signature does not cover are named in the result", () => {
  const row = get("SELECT * FROM artifacts WHERE name='negctl-thing'");
  const result = verifyArtifact("negctl-thing", "1.0.0");
  assert.deepEqual([...result.notCovered].sort(), ["actor", "created", "status"]);
  // and the control that proves the list is true: changing one of them passes
  run("UPDATE artifacts SET actor=? WHERE id=?", "someone-else", row.id);
  const changed = verifyArtifact("negctl-thing", "1.0.0");
  assert.equal(changed.ok, true, "actor is outside the signature, as the result says");
  assert.ok(changed.notCovered.includes("actor"));
  run("UPDATE artifacts SET actor=? WHERE id=?", row.actor, row.id);
});
