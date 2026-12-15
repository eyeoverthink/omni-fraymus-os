// lineage attack tests — ancestry must be provable, not narrated.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const { deriveLineage, verifyLineage, inheritancePartition } = await import("../../core/lineage.mjs");

const h = (s) => crypto.createHash("sha256").update(s).digest("hex");

test("genesis: parentless lineage is generation 0 and self-verifying", () => {
  const genesis = deriveLineage({ parents: [], subjectHash: h("genesis-subject") });
  assert.equal(genesis.generation, 0);
  const verdict = verifyLineage(genesis, { parents: [], subjectHash: h("genesis-subject") });
  assert.equal(verdict.valid, true);
});

test("descent: child generation exceeds parent, seal binds ancestry", () => {
  const parent = deriveLineage({ parents: [], subjectHash: h("parent") });
  const child = deriveLineage({ parents: [parent], subjectHash: h("child") });
  assert.equal(child.generation, 1);
  const verdict = verifyLineage(child, { parents: [parent], subjectHash: h("child") });
  assert.equal(verdict.valid, true, "true ancestry reconstructs the seal");
});

test("ATTACK: a forged parent set produces a different seal — detection is intrinsic", () => {
  const real = deriveLineage({ parents: [], subjectHash: h("real-parent") });
  const forged = deriveLineage({ parents: [], subjectHash: h("forged-parent") });
  const child = deriveLineage({ parents: [real], subjectHash: h("child") });
  // claim descent from the forged parent instead — the seal must not reconstruct
  const verdict = verifyLineage(child, { parents: [forged], subjectHash: h("child") });
  assert.equal(verdict.valid, false);
  assert.match(verdict.error, /seal mismatch/);
});

test("ATTACK: swapped subject breaks the seal — you cannot rebind ancestry", () => {
  const parent = deriveLineage({ parents: [], subjectHash: h("parent") });
  const record = deriveLineage({ parents: [parent], subjectHash: h("honest-subject") });
  // attempt to reuse the lineage for a different subject — the attack on provenance
  const verdict = verifyLineage(record, { parents: [parent], subjectHash: h("stolen-subject") });
  assert.equal(verdict.valid, false);
});

test("ATTACK: tampered generation is detectable through the seal", () => {
  const parent = deriveLineage({ parents: [], subjectHash: h("parent") });
  const record = deriveLineage({ parents: [parent], subjectHash: h("child") });
  const tampered = { ...record, generation: 99 };
  const verdict = verifyLineage(tampered, { parents: [parent], subjectHash: h("child") });
  assert.equal(verdict.valid, false, "generation is inside the seal — inflating it breaks the chain");
});

test("multi-parent descent: order-independent ancestry, exact partition", () => {
  const a = deriveLineage({ parents: [], subjectHash: h("parent-a") });
  const b = deriveLineage({ parents: [], subjectHash: h("parent-b") });
  const child1 = deriveLineage({ parents: [a, b], subjectHash: h("child") });
  const child2 = deriveLineage({ parents: [b, a], subjectHash: h("child") });
  assert.equal(child1.seal, child2.seal, "parent order must not matter — ancestry is a set");
  const partition = inheritancePartition(child1, [a, b]);
  assert.equal(partition.partitionExact, true);
  assert.equal(partition.parentCount, 2);
  assert.equal(partition.generationAdvance, 1);
});

test("missing parents are reported, not papered over — crash orphans keep honest gaps", () => {
  const a = deriveLineage({ parents: [], subjectHash: h("parent-a") });
  const b = deriveLineage({ parents: [], subjectHash: h("parent-b") });
  const child = deriveLineage({ parents: [a, b], subjectHash: h("child") });
  // only one parent survives a crash — the partition must say exactly what is missing
  const partition = inheritancePartition(child, [a]);
  assert.equal(partition.partitionExact, false);
  assert.deepEqual(partition.parentsMissing, [b.seal]);
});

test("malformed inputs refuse loudly", () => {
  assert.throws(() => deriveLineage({ parents: [], subjectHash: "not-a-hash" }), /sha256/);
  assert.throws(() => deriveLineage({ parents: [{ seal: "junk" }], subjectHash: h("x") }), /prior lineage/);
  const many = Array.from({ length: 17 }, (_, i) => deriveLineage({ parents: [], subjectHash: h("p" + i) }));
  assert.throws(() => deriveLineage({ parents: many, subjectHash: h("x") }), /capped/);
});
