import { bootStatus } from "./boot.mjs";
import { verify as verifyLedger } from "./ledger.mjs";
import { nvmeStatus, verifyWal } from "./nvme.mjs";
import { registerArtifact, verifyArtifact } from "./registry.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, iso } from "./util.mjs";

const EVIDENCE_SCHEMA = "agentic-os.evidence-phase/1";
const ARTIFACT_KIND = "evidence-phase";

function validName(value) {
  return /^[A-Za-z0-9_.:-]{1,100}$/.test(value || "");
}

function validateEvidence(input) {
  if (!validName(input.phase)) throw Error("Invalid evidence phase");
  if (!validName(input.version || "1.0.0")) throw Error("Invalid evidence version");
  if (typeof input.title !== "string" || !input.title.trim()) throw Error("Evidence title required");
  if (input.claims !== undefined) {
    if (!Array.isArray(input.claims) || input.claims.length > 64) throw Error("claims must be an array of at most 64 entries");
    for (const claim of input.claims) {
      if (typeof claim !== "string" || claim.length > 2000) throw Error("claims must be strings of at most 2000 characters");
    }
  }
  if (input.measurements !== undefined) {
    if (!input.measurements || typeof input.measurements !== "object" || Array.isArray(input.measurements)) throw Error("measurements must be an object");
    if (Buffer.byteLength(canonical(input.measurements)) > 32 * 1024) throw Error("Evidence measurements too large");
  }
  assertNoSecrets(input, "Evidence");
}

export function captureEvidence(input, { actor = "operator" } = {}) {
  validateEvidence(input);
  const version = input.version || "1.0.0";
  const status = bootStatus();
  const ledger = verifyLedger();
  const nvme = nvmeStatus();
  // evidence reads every sealed archive's bytes; it never certifies from a cache
  const wal = verifyWal({ repair: false, fresh: true });
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    phase: input.phase,
    title: input.title,
    version,
    capturedAt: iso(),
    actor,
    claims: input.claims || [],
    measurements: input.measurements || {},
    runtime: {
      boot: status,
      ledger,
      nvme: {
        slabBytes: nvme.bytes,
        weightsBytes: nvme.layout.weights.bytes,
        kvSlots: nvme.kvRing.slots,
        residentPages: nvme.prefetch.residentPages,
        wal: nvme.wal,
        walVerification: wal,
      },
    },
    boundary: "Evidence records what was measured in this runtime. It does not prove raw-NVMe, production authentication, model offload, or hosted operation unless those facts are explicitly measured.",
  };
  const artifact = registerArtifact({
    kind: ARTIFACT_KIND,
    name: input.phase,
    version,
    manifest: evidence,
    actor,
  });
  append("evidence.capture", actor, { phase: input.phase, version, artifact: artifact.id, hash: artifact.hash });
  return { evidence, artifact, verification: verifyArtifact(input.phase, version) };
}

export function verifyEvidence(phase, version = "") {
  return verifyArtifact(phase, version);
}
