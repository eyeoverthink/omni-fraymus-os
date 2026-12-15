// lineage.mjs — generational lineage for processes, artifacts, and instances.
//
// ported from two of the user's systems that each hold half the idea:
//   - rigidbody-dna-sim: exact per-locus provenance — every element of the
//     child tracked to parent A, parent B, or mutation, partitioning to 100%
//   - fraynix-continuity lineage vault: sealed ancestry records between
//     diverged instances — "the chain preserves the decisions, not the
//     experience of making them"
//
// the law this module enforces: lineage is INTRINSIC, not extrinsic.
// a thing carries its own ancestry. you do not track an instance by watching
// it — the instance proves where it came from, to anyone, anywhere, without
// asking the system that spawned it. absence of notification is not absence
// of process: a crash orphan still carries its descent.
//
// a lineage record:
//   parents    — content hashes of the exact ancestors (0 = genesis)
//   generation — longest parent chain + 1 (genesis = 0)
//   subject    — what this lineage binds to (process row, artifact, seed)
//   chain      — sha256(parentLineageHashes ++ subjectHash): the descent seal

import { sha256, canonical, now } from "./util.mjs";

const MAX_PARENTS = 16;

// compute a lineage record for a new instance. parents are prior lineage
// records (or null for genesis). the seal binds ancestry AND subject in one
// hash — you cannot swap the subject without breaking the chain.
export function deriveLineage({ parents = [], subjectHash }) {
  if (!/^[0-9a-f]{64}$/.test(subjectHash || "")) throw Error("lineage subject must be a sha256 hex");
  if (!Array.isArray(parents)) throw Error("parents must be an array");
  if (parents.length > MAX_PARENTS) throw Error(`lineage parents capped at ${MAX_PARENTS}`);
  for (const p of parents) {
    if (!p || typeof p !== "object" || !/^[0-9a-f]{64}$/.test(p.seal || "") || !Number.isInteger(p.generation)) {
      throw Error("each parent must be a prior lineage record with seal and generation");
    }
  }
  const generation = parents.length === 0 ? 0 : Math.max(...parents.map((p) => p.generation)) + 1;
  const parentSeals = parents.map((p) => p.seal).sort(); // order-independent ancestry
  const seal = sha256(canonical({ parentSeals, subjectHash, generation }));
  return {
    schema: "agentic-os.lineage/1",
    parents: parentSeals,
    generation,
    subjectHash,
    seal,
    at: now(),
  };
}

// verify a lineage record against its claimed parents and subject.
// negative-space verification: not just 'is the hash right' but 'does the
// claimed ancestry actually reconstruct the seal'. a forged parent set
// produces a different seal — that IS the detection.
export function verifyLineage(record, { parents = [], subjectHash } = {}) {
  if (!record || record.schema !== "agentic-os.lineage/1") return { valid: false, error: "not a lineage record" };
  const useSubject = subjectHash || record.subjectHash;
  try {
    const recomputed = deriveLineage({ parents, subjectHash: useSubject });
    const sealMatches = recomputed.seal === record.seal;
    // EVERY claimed field must match recomputation, not just the seal:
    // generation is derived from parents at verify time, so a record
    // inflating its generation keeps a valid-looking seal unless the
    // field itself is compared. the attack test caught this — verification
    // means the whole record reconstructs, not one hash inside it.
    const generationMatches = recomputed.generation === record.generation;
    const valid = sealMatches && generationMatches;
    return {
      valid,
      generation: record.generation,
      depth: parents.length === 0 ? (record.generation === 0 ? "genesis" : "genesis-claimed-but-unverifiable") : "verified-against-parents",
      error: valid ? null : !sealMatches
        ? "seal mismatch — ancestry or subject was altered after sealing"
        : "generation mismatch — claimed descent step does not reconstruct from claimed parents",
    };
  } catch (e) {
    return { valid: false, error: String(e.message || e) };
  }
}

// ancestry extraction for DNA-sim-style partition: given a child lineage and
// the full parent records, report exact inheritance structure. contribution
// is binary per-parent in this slice (present or absent in the parent set) —
// per-locus granularity belongs to systems that carry loci. what matters here
// is the LAW: inheritance partitions exactly, never exceeds 100%, and any
// remainder is mutation — what this instance adds that no parent carried.
export function inheritancePartition(record, parentRecords = []) {
  const claimed = new Set(record.parents || []);
  const found = parentRecords.filter((p) => claimed.has(p.seal));
  const missing = [...claimed].filter((s) => !parentRecords.some((p) => p.seal === s));
  const total = claimed.size;
  const accounted = found.length;
  return {
    parentCount: total,
    parentsPresent: accounted,
    parentsMissing: missing,
    partitionExact: missing.length === 0,
    // the mutation analog: what generation advance this instance claims
    // beyond its deepest parent — the descent step itself
    generationAdvance: found.length ? record.generation - Math.max(...found.map((p) => p.generation)) : null,
  };
}
