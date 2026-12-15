import { all, get, run } from "./store.mjs";
import { append } from "./ledger.mjs";
import { getArtifact, listArtifacts, registerArtifact, verifyArtifact } from "./registry.mjs";
import { assertNoSecrets, canonical, now, sha256, uuid } from "./util.mjs";
import { hdcClassify } from "./hdcops.mjs";
import { frameCapsule, interrogateCapsuleSync } from "./wasmcapsule.mjs";

const TYPES = new Set(["any", "string", "number", "boolean", "object", "array", "null"]);
const OPERATIONS = new Set([
  "identity",
  "uppercase",
  "lowercase",
  "trim",
  "parse-number",
  "number-add",
  "number-multiply",
  "number-divide",
  "boolean-not",
  "json-stringify",
  "json-parse",
  "hdc-classify",
  "capsule-frame",
  "capsule-inspect",
]);

export function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function typeCompatible(actual, expected) {
  return expected === "any" || actual === expected;
}

export function validateComponentManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw Error("Component manifest object required");
  if (manifest.schema !== "agentic-os.component/1") throw Error("Component schema must be agentic-os.component/1");
  if (!TYPES.has(manifest.input)) throw Error(`Unknown component input type ${manifest.input}`);
  if (!TYPES.has(manifest.output)) throw Error(`Unknown component output type ${manifest.output}`);
  if (!OPERATIONS.has(manifest.operation)) throw Error(`Unknown component operation ${manifest.operation}`);
  if ("parameter" in manifest && typeof manifest.parameter !== "number" && typeof manifest.parameter !== "string" && typeof manifest.parameter !== "boolean")
    throw Error("Component parameter must be a scalar");
  return {
    schema: manifest.schema,
    input: manifest.input,
    output: manifest.output,
    operation: manifest.operation,
    parameter: manifest.parameter,
    description: String(manifest.description || ""),
  };
}

export function executeComponent(manifest, input) {
  const spec = validateComponentManifest(manifest);
  const actual = typeOf(input);
  if (!typeCompatible(actual, spec.input))
    throw Error(`Component input type mismatch: expected ${spec.input}, got ${actual}`);
  let output;
  switch (spec.operation) {
    case "identity":
      output = input;
      break;
    case "uppercase":
      output = String(input).toUpperCase();
      break;
    case "lowercase":
      output = String(input).toLowerCase();
      break;
    case "trim":
      output = String(input).trim();
      break;
    case "parse-number": {
      const n = Number(input);
      if (!Number.isFinite(n)) throw Error("Input does not parse to a finite number");
      output = n;
      break;
    }
    case "number-add":
      output = Number(input) + Number(spec.parameter ?? 0);
      break;
    case "number-multiply":
      output = Number(input) * Number(spec.parameter ?? 1);
      break;
    case "number-divide": {
      const divisor = Number(spec.parameter ?? 1);
      if (divisor === 0) throw Error("Component divisor cannot be zero");
      output = Number(input) / divisor;
      break;
    }
    case "boolean-not":
      output = !input;
      break;
    case "json-stringify":
      output = JSON.stringify(input);
      break;
    case "json-parse":
      output = JSON.parse(String(input));
      break;
    case "capsule-frame": {
      // the cascade operation: payload text becomes a self-verifying WASM
      // capsule. deterministic — same input frames to the same bytes.
      // output carries base64 wasm + metadata; storage belongs to the bus.
      const framed = frameCapsule(String(input), { owner: "composer", memo: typeof spec.parameter === "string" ? spec.parameter : "" });
      output = {
        kind: "wasm-capsule/1",
        wasmBase64: framed.wasm.toString("base64"),
        bytes: framed.bytes,
        tag: framed.tag,
        sha256: framed.manifest.sha256,
      };
      break;
    }
    case "capsule-inspect": {
      // execution-verified inspection: instantiate (sync, importless),
      // interrogate, re-verify — output is the verdict, never the raw payload.
      // what a workflow learns about a capsule is whether it PROVES, not what it claims.
      if (!input || typeof input !== "object" || typeof input.wasmBase64 !== "string") throw Error("capsule-inspect expects a framed capsule object");
      const verdict = interrogateCapsuleSync(Buffer.from(input.wasmBase64, "base64"));
      output = {
        verdict: verdict.verdict,
        accepted: verdict.accepted,
        why: verdict.why || null,
        payloadLength: verdict.payload ? verdict.payload.length : 0,
        payloadText: verdict.accepted && verdict.payload ? verdict.payload.toString("utf8").slice(0, 4000) : null,
      };
      break;
    }
    case "hdc-classify": {
      // the graft operation: deterministic hyperdimensional classification
      // against a hash-verified organism seed. parameter may carry a seed
      // path override; otherwise HDC_SEED env governs. a tampered seed does
      // not execute — provenance is a precondition, not a feature.
      output = hdcClassify(String(input), typeof spec.parameter === "string" ? spec.parameter : undefined);
      break;
    }
    default:
      throw Error(`No executor for ${spec.operation}`);
  }
  const outputType = typeOf(output);
  if (!typeCompatible(outputType, spec.output))
    throw Error(`Component output type mismatch: expected ${spec.output}, got ${outputType}`);
  if (!Number.isFinite(output) && typeof output === "number") throw Error("Component produced a non-finite number");
  return output;
}

export function registerComponent({ name, version = "1.0.0", manifest }) {
  const valid = validateComponentManifest(manifest);
  return registerArtifact({ kind: "component", name, version, manifest: valid });
}

export function listComponents() {
  return listArtifacts({ kind: "component", limit: 500 });
}

function resolveStep(step, index) {
  if (typeof step === "string") return { use: step };
  if (!step || typeof step !== "object" || Array.isArray(step)) throw Error(`Chain step ${index + 1} must be a component name or object`);
  if (typeof step.use !== "string" || !step.use) throw Error(`Chain step ${index + 1} requires use`);
  return step;
}

export function validateChain(chain) {
  if (!Array.isArray(chain) || !chain.length || chain.length > 64)
    throw Error("Chain must contain 1 to 64 steps");
  const resolved = [];
  let previousOutput = "any";
  for (const [index, raw] of chain.entries()) {
    const step = resolveStep(raw, index);
    const artifact = getArtifact(step.use, step.version || "");
    if (!artifact || artifact.kind !== "component") throw Error(`Unknown component ${step.use}`);
    const verification = verifyArtifact(step.use, step.version || "");
    if (!verification.ok) throw Error(`Component ${step.use} failed registry verification`);
    const spec = validateComponentManifest(artifact.manifest);
    if (index > 0 && !typeCompatible(previousOutput, spec.input))
      throw Error(`Socket mismatch at step ${index + 1}: ${previousOutput} cannot feed ${spec.input}`);
    resolved.push({
      use: artifact.name,
      version: artifact.version,
      hash: artifact.hash,
      input: spec.input,
      output: spec.output,
      operation: spec.operation,
    });
    previousOutput = spec.output;
  }
  return {
    inputType: resolved[0]?.input || "any",
    outputType: previousOutput,
    steps: resolved,
  };
}

export function executeChain(chain, input) {
  const typed = validateChain(chain);
  const trace = [];
  let value = input;
  const inputType = typeOf(input);
  if (!typeCompatible(inputType, typed.inputType))
    throw Error(`Workflow input type mismatch: expected ${typed.inputType}, got ${inputType}`);
  for (const [index, step] of typed.steps.entries()) {
    const artifact = getArtifact(step.use, step.version);
    const started = performance.now();
    value = executeComponent(artifact.manifest, value);
    trace.push({
      index,
      component: step.use,
      version: step.version,
      hash: step.hash,
      outputType: typeOf(value),
      durationMs: Math.round((performance.now() - started) * 1000) / 1000,
    });
  }
  return { output: value, outputType: typeOf(value), trace, inputType: typed.inputType, chainOutputType: typed.outputType };
}

export function registerWorkflow({ name, agent = "kernel", chain, sampleInput = null }) {
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(name || "")) throw Error("Invalid workflow name");
  assertNoSecrets({ chain, sampleInput }, "Workflow definition");
  const typed = validateChain(chain);
  const execution = executeChain(chain, sampleInput);
  const id = uuid();
  const created = now();
  const verification = {
    ok: true,
    sampleInput,
    output: execution.output,
    outputType: execution.outputType,
    chainHash: sha256(canonical(typed.steps)),
    trace: execution.trace,
  };
  run(
    "INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?,?)",
    id,
    name,
    agent,
    typed.inputType,
    typed.outputType,
    canonical(chain),
    canonical(sampleInput),
    canonical(verification),
    created,
  );
  append("workflow.register", agent, { id, name, inputType: typed.inputType, outputType: typed.outputType, chainHash: verification.chainHash });
  return { id, name, agent, inputType: typed.inputType, outputType: typed.outputType, chain, sampleInput, verification, created };
}

const workflowOut = (row) => ({
  id: row.id,
  name: row.name,
  agent: row.agent,
  inputType: row.input_type,
  outputType: row.output_type,
  chain: JSON.parse(row.chain),
  sampleInput: JSON.parse(row.sample),
  verification: row.verification ? JSON.parse(row.verification) : null,
  created: row.created,
});

export function listWorkflows({ limit = 100 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  return all("SELECT * FROM workflows ORDER BY created DESC LIMIT ?", limit).map(workflowOut);
}

export function getWorkflow(idOrName) {
  const row = get("SELECT * FROM workflows WHERE id=? OR name=? ORDER BY created DESC LIMIT 1", idOrName, idOrName);
  return row ? workflowOut(row) : null;
}

export function runWorkflow(idOrName, input, { actor = "" } = {}) {
  assertNoSecrets(input, "Workflow input");
  const workflow = getWorkflow(idOrName);
  if (!workflow) throw Error(`Unknown workflow ${idOrName}`);
  const execution = executeChain(workflow.chain, input);
  append("workflow.run", actor || workflow.agent, {
    workflow: workflow.id,
    name: workflow.name,
    outputType: execution.outputType,
    outputHash: sha256(canonical(execution.output ?? null)),
  });
  return { workflow, ...execution };
}

export function seedComponents() {
  const seeds = [
    ["text.identity", { schema: "agentic-os.component/1", input: "string", output: "string", operation: "identity", description: "Pass text through unchanged." }],
    ["text.uppercase", { schema: "agentic-os.component/1", input: "string", output: "string", operation: "uppercase", description: "Uppercase text." }],
    ["text.trim", { schema: "agentic-os.component/1", input: "string", output: "string", operation: "trim", description: "Trim surrounding whitespace." }],
    ["number.parse", { schema: "agentic-os.component/1", input: "string", output: "number", operation: "parse-number", description: "Parse numeric text." }],
    ["number.double", { schema: "agentic-os.component/1", input: "number", output: "number", operation: "number-multiply", parameter: 2, description: "Multiply a number by two." }],
  ];
  const registered = [];
  for (const [name, manifest] of seeds) {
    if (!getArtifact(name, "1.0.0")) registered.push(registerComponent({ name, version: "1.0.0", manifest }));
  }
  return { seeded: seeds.length, registered: registered.length };
}
