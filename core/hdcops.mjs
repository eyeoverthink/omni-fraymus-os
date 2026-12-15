// hdcops.mjs — the first graft. The organism's crystallized capability as an
// OS-native deterministic operation.
//
// architecture, honestly:
//   - the ALGEBRA comes from the shared package (@eyeoverthink/hdc-gate) —
//     linked, never copied. one algebra underneath both systems.
//   - the CAPABILITY comes from an organism seed — the hash-sealed export of
//     what inference paid for. this file is the seed import path: the
//     resurrection ritual's first real use.
//   - the seal is verified at load. a tampered seed does not load — capability
//     that cannot prove its provenance is not capability.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

let cached = null;

// The algebra is loaded on first use, not at import. The system must boot, and
// every subsystem that does not classify must work, on a machine where the
// sibling package is absent. Only the hdc-classify operation needs it, and that
// operation says so plainly when it cannot have it.
let algebra = null;
function loadAlgebra() {
  if (algebra) return algebra;
  try {
    algebra = createRequire(import.meta.url)("@eyeoverthink/hdc-gate");
  } catch (error) {
    // only when it is this package that is missing, not something it depends on
    if ((error?.code === "MODULE_NOT_FOUND" || error?.code === "ERR_MODULE_NOT_FOUND") && /hdc-gate['"]/.test(String(error.message))) {
      throw Object.assign(
        Error("hdc-classify is unavailable: the @eyeoverthink/hdc-gate package is not installed (expected at ../npm-packages/hdc-gate)"),
        { code: "HDC_GATE_UNAVAILABLE" },
      );
    }
    throw error;
  }
  return algebra;
}

export function hdcAvailable() {
  try { loadAlgebra(); return true; } catch { return false; }
}

function canonicalize(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

// mirrors boardroom seed.mjs verifySeed — duplicated logic, single source of
// truth is the seed format itself; both sides of the boundary must verify
// independently or the seal means nothing
export function verifySeedPayload(seed) {
  if (!seed || seed.format !== "organism-seed/1") return { ok: false, why: "not an organism-seed/1 artifact" };
  const { created, manifest, ...rest } = seed;
  const { hash, ...manifestRest } = manifest ?? {};
  const recomputed = createHash("sha256").update(canonicalize({ ...rest, manifest: manifestRest })).digest("hex");
  return recomputed === hash
    ? { ok: true, hash }
    : { ok: false, why: "hash mismatch — the capability inside this seed was altered after sealing" };
}

export function loadSeedPrototypes(seedPath = process.env.HDC_SEED) {
  if (cached && cached.path === seedPath) return cached;
  if (!seedPath) throw Error("hdc-classify requires HDC_SEED — a path to a verified organism seed");
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  const verdict = verifySeedPayload(seed);
  if (!verdict.ok) throw Error(`seed refused: ${verdict.why}`);
  cached = {
    path: seedPath,
    protos: loadAlgebra().trainPrototypes(seed.training),
    hash: verdict.hash,
    seats: seed.manifest?.seats ?? Object.keys(seed.training).length,
  };
  return cached;
}

export function hdcClassify(text, seedPath) {
  const { protos } = loadSeedPrototypes(seedPath);
  const verdict = loadAlgebra().classify(protos, String(text));
  return {
    cls: verdict.cls,
    score: verdict.score,
    margin: verdict.margin,
    runnerUp: verdict.runnerUp,
    gated: verdict.margin >= 0.02,
  };
}

// test hook — cache invalidation must be explicit, never implicit
export function clearHdcCache() {
  cached = null;
}
