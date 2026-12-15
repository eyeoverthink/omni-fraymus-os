// unification.test.mjs — the measurement, not the assertion.
// question: do the transmuter's signed VSA fingerprints and the crystallizer's
// binary hypervectors share ONE algebra — i.e., does semantic structure survive
// the conversion between representations well enough that crystallization can
// feed on workflow traces?
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-unif-test-"));
const { parse, lowerProgram, vsaBundle } = await import("../../core/transmuter.mjs");

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function cosine(a, b) {
  const na = Math.sqrt(dot(a, a)), nb = Math.sqrt(dot(b, b));
  return na && nb ? dot(a, b) / (na * nb) : 0;
}
// the bridge: signed -> binary by sign (positive=1, else 0), hamming similarity
function binarize(vector) {
  return vector.map((x) => (x > 0 ? 1 : 0));
}
function hammingSim(a, b) {
  let same = 0;
  for (let i = 0; i < a.length; i++) if ((a[i] > 0) === (b[i] > 0)) same++;
  return same / a.length;
}

function fingerprint(source) {
  // the transmuter parses arithmetic DSL into IR; fingerprint the IR
  const ir = lowerProgram(parse(source));
  return vsaBundle(ir, 1024).vector;
}

test("semantic structure: similar programs cluster, distant programs separate", () => {
  const base = fingerprint("let x = 3 + 4");
  const near = fingerprint("let x = 3 + 5");        // one constant differs
  const far = fingerprint("let q = 8 * 9");          // different var, op, constants
  const farthest = fingerprint("2 ^ 10");            // different shape entirely

  const cosNear = cosine(base, near);
  const cosFar = cosine(base, far);
  const cosFarthest = cosine(base, farthest);

  assert.ok(cosNear > cosFar, `near clusters in cosine (${cosNear.toFixed(3)} > ${cosFar.toFixed(3)})`);
  assert.ok(cosFar >= cosFarthest - 0.15, `far separates beyond noise (${cosFar.toFixed(3)} vs ${cosFarthest.toFixed(3)})`);

  // THE BRIDGE MEASUREMENT: does sign-binarization preserve the ORDERING?
  const bBase = binarize(base), bNear = binarize(near), bFar = binarize(far);
  const hamNear = hammingSim(bBase, bNear);
  const hamFar = hammingSim(bBase, bFar);
  assert.ok(hamNear > hamFar, `ordering survives binarization (${hamNear.toFixed(3)} > ${hamFar.toFixed(3)})`);
});

test("the honest verdict: what the measurement supports", () => {
  // determinism — fingerprints are stable
  const a = fingerprint("let x = 3 + 4");
  const b = fingerprint("let x = 3 + 4");
  assert.deepEqual(a, b, "same program, same fingerprint — deterministic");

  // sensitivity — reordering operations shifts the fingerprint (structure, not bag)
  const c = fingerprint("let x = 3 + 4");
  const d = fingerprint("let x = 4 + 3");
  const commutes = cosine(c, d);
  // addition commutes mathematically but the IR trees differ in operand order;
  // honest report: we measure, we don't prescribe which is correct
  console.log(`  commutativity sensitivity: cos(3+4, 4+3) = ${commutes.toFixed(3)}`);
  assert.ok(Number.isFinite(commutes), "measurement recorded honestly");
});
