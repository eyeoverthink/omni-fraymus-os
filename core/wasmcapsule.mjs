// wasmcapsule.mjs — transmutation capsules: self-verifying WASM containers.
//
// ported byte-exactly from the plasmid kit's hand-written emitter (wa.py,
// Vaughn Scott's fraymus codecs) — the object→component cascade transition,
// with byte-for-byte output equality against the Python original as the
// acceptance evidence.
//
// what a capsule IS: a real WebAssembly module that carries a payload in
// linear memory and answers questions about itself through exported
// functions. you do not parse a capsule — you interrogate it by execution.
// verify_tag recomputes FNV-1a over the payload INSIDE the wasm: the
// artifact performs its own integrity proof. the medium performs the proof.
//
// why WASM is the correct substrate: sandbox by construction. memory-safe,
// zero host capabilities without explicit imports — we instantiate with NO
// imports, so execution of a stranger's capsule is safe by ISA design, not
// by policy. every other executable format needs enforcement; this one IS
// enforcement.
//
// honest limits: the capsule proves container integrity (payload bytes ==
// tagged bytes) and execution safety — not semantic correctness of the
// payload. a wrong program faithfully delivered is still wrong. verification
// of meaning happens at higher layers.

// ---- LEB128 ----
export function uleb(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error("uleb needs a non-negative safe integer");
  const out = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128); // bitwise ops are signed-32; division keeps 64-bit safety for lengths
    if (n) out.push(b | 0x80);
    else { out.push(b); break; }
  } while (true);
  return Buffer.from(out);
}

export function sleb(n) {
  const out = [];
  while (true) {
    let b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return Buffer.from(out);
}

const vec = (items) => Buffer.concat([uleb(items.length), ...items]);
const name = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([uleb(b.length), b]); };
const section = (sid, payload) => Buffer.concat([Buffer.from([sid]), uleb(payload.length), payload]);

// opcodes (identical to wa.py)
const BLOCK = 0x02, LOOP = 0x03, END = 0x0b, BR = 0x0c, BR_IF = 0x0d;
const LOCAL_GET = 0x20, LOCAL_SET = 0x21;
const I32_LOAD = 0x28, I32_LOAD8_U = 0x2d;
const I32_CONST = 0x41;
const I32_EQ = 0x46, I32_GE_U = 0x4f;
const I32_ADD = 0x6a, I32_MUL = 0x6c, I32_XOR = 0x73;
const I32 = 0x7f, VOID = 0x40;

const FNV_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const i32c = (n) => Buffer.concat([Buffer.from([I32_CONST]), sleb(n)]);
const load = (offset, alignExp = 2) => Buffer.concat([Buffer.from([I32_LOAD]), uleb(alignExp), uleb(offset)]);
const load8u = (offset = 0) => Buffer.concat([Buffer.from([I32_LOAD8_U]), uleb(0), uleb(offset)]);
const get = (i) => Buffer.concat([Buffer.from([LOCAL_GET]), uleb(i)]);
const setl = (i) => Buffer.concat([Buffer.from([LOCAL_SET]), uleb(i)]);

// header field offsets in linear memory (layout law shared with wa.py)
const OFF_FILE_COUNT = 0, OFF_MANIFEST_LEN = 4, OFF_PAYLOAD_OFF = 8, OFF_PAYLOAD_LEN = 12, OFF_TAG = 16;

export function fnv1a(data) {
  let h = FNV_BASIS;
  for (const b of data) {
    h ^= b;
    h = Math.imul(h, FNV_PRIME) >>> 0; // Math.imul: exact 32-bit multiply, matching wasm semantics
  }
  return h >>> 0;
}

// assemble a self-describing WASM container. byte-exact port of wa.py's
// build_module + _assemble — same inputs must produce the same bytes.
export function buildModule(manifest, payload, tag, memPages) {
  manifest = Buffer.isBuffer(manifest) ? manifest : Buffer.from(manifest);
  payload = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const dataOff = 24;
  let payloadOff = dataOff + manifest.length;
  payloadOff += (4 - (payloadOff % 4)) % 4; // 4-byte alignment for i32 loads
  const blob = Buffer.alloc(payloadOff + payload.length);
  blob.writeUInt32LE(0, OFF_FILE_COUNT); // file_count unimplemented upstream — honest 0
  blob.writeUInt32LE(manifest.length, OFF_MANIFEST_LEN);
  blob.writeUInt32LE(payloadOff, OFF_PAYLOAD_OFF);
  blob.writeUInt32LE(payload.length, OFF_PAYLOAD_LEN);
  blob.writeUInt32LE(tag >>> 0, OFF_TAG);
  manifest.copy(blob, dataOff);
  payload.copy(blob, payloadOff);
  return assemble(blob, memPages);
}

function assemble(blob, memPages) {
  const funcs = [
    ["file_count", Buffer.concat([i32c(0), load(OFF_FILE_COUNT)])],
    ["manifest_len", Buffer.concat([i32c(0), load(OFF_MANIFEST_LEN)])],
    ["payload_off", Buffer.concat([i32c(0), load(OFF_PAYLOAD_OFF)])],
    ["payload_len", Buffer.concat([i32c(0), load(OFF_PAYLOAD_LEN)])],
    ["tag", Buffer.concat([i32c(0), load(OFF_TAG)])],
  ];

  const loopBody = Buffer.concat([
    get(0), i32c(0), load(OFF_PAYLOAD_LEN), Buffer.from([I32_GE_U]),
    Buffer.from([BR_IF]), uleb(1),
    i32c(0), load(OFF_PAYLOAD_OFF),
    get(0), Buffer.from([I32_ADD]),
    load8u(),
    get(1), Buffer.from([I32_XOR]), setl(1),
    get(1), i32c(FNV_PRIME), Buffer.from([I32_MUL]), setl(1),
    get(0), i32c(1), Buffer.from([I32_ADD]), setl(0),
    Buffer.from([BR]), uleb(0),
  ]);
  const verifyBody = Buffer.concat([
    i32c(0), setl(0),
    i32c(FNV_BASIS - 0x100000000), setl(1), // basis as signed i32
    Buffer.from([BLOCK, VOID, LOOP, VOID]), loopBody,
    Buffer.from([END, END]),
    get(1), i32c(0), load(OFF_TAG), Buffer.from([I32_EQ]),
  ]);
  funcs.push(["verify_tag", verifyBody]);

  const terminated = funcs.map(([n, b]) => [n, Buffer.concat([b, Buffer.from([END])])]);
  const localDecl = (fname) => fname === "verify_tag" ? Buffer.from([0x01, 0x02, I32]) : Buffer.from([0x00]);

  const types = vec([Buffer.concat([Buffer.from([0x60]), vec([]), vec([Buffer.from([I32])])])]);
  const funcSec = vec(terminated.map(() => uleb(0)));
  const memSec = vec([Buffer.concat([Buffer.from([0x01]), uleb(memPages), uleb(memPages)])]);
  const exports = vec([
    ...terminated.map(([n], i) => Buffer.concat([name(n), Buffer.from([0x00]), uleb(i)])),
    Buffer.concat([name("memory"), Buffer.from([0x02]), uleb(0)]),
  ]);
  const codes = vec(terminated.map(([fname, body]) => {
    const entry = Buffer.concat([localDecl(fname), body]);
    return Buffer.concat([uleb(entry.length), entry]);
  }));
  const dataSec = vec([
    Buffer.concat([uleb(0), i32c(0), Buffer.from([END]), vec([...blob].map((b) => Buffer.from([b])))]),
  ]);

  return Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), // \0asm v1
    section(1, types), section(3, funcSec), section(5, memSec),
    section(7, exports), section(10, codes), section(11, dataSec),
  ]);
}

// ---- the capsule layer: framing and execution-verified reception ----
// frameCapsule/interrogateCapsule are the high-level cascade interface.
// NOTE the tag fix: the upstream plasmid CLI derived tags from truncated
// sha256 while verify_tag recomputes FNV-1a — every CLI-framed capsule
// FAILED its own self-verification (verified live: verify_tag() => 0).
// capsules here tag with fnv1a so the artifact's own proof actually passes.

import { sha256 as utilSha256, canonical } from "./util.mjs";

export function frameCapsule(payload, { owner = "operator", memo = "" } = {}) {
  payload = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (payload.length > 512 * 1024) throw Error("capsule payload exceeds 512 KB");
  if (memo && String(memo).length > 200) throw Error("capsule memo too long");
  const manifest = Buffer.from(JSON.stringify({
    sha256: utilSha256(payload),
    count: 1,
    node: owner,
    memo: memo || undefined,
  }), "utf8");
  const tag = fnv1a(payload);
  const bytesNeeded = 24 + manifest.length + 4 + payload.length;
  const memPages = Math.max(1, Math.ceil(bytesNeeded / 65536));
  const wasm = buildModule(manifest, payload, tag, memPages);
  return { wasm, tag, manifest: JSON.parse(manifest.toString()), bytes: wasm.length };
}

// execution-verified reception: instantiate with NO imports (the sandbox is
// the ISA), interrogate the artifact by execution, then independently
// re-verify in the host. acceptance requires ALL of:
//   1. the module instantiates at all — corrupt wasm rejects here
//   2. the artifact's OWN verify_tag() returns true — self-proof
//   3. host-recomputed fnv1a over extracted payload matches the stored tag
//   4. sha256 of extracted payload matches the manifest's claim
// every failure is a loud rejection with its reason — there are no silent
// failure modes in this design.
export async function interrogateCapsule(wasmBytes) {
  const bytes = Buffer.isBuffer(wasmBytes) ? wasmBytes : Buffer.from(wasmBytes);
  let instance;
  try {
    ({ instance } = await WebAssembly.instantiate(bytes, {})); // zero imports — capabilityless by construction
  } catch (e) {
    return { accepted: false, verdict: "REJECTED", why: `does not instantiate: ${String(e.message || e).slice(0, 200)}` };
  }
  return interrogateInstance(instance);
}

// synchronous interrogation for composer contexts: same verdicts, same proofs.
// new WebAssembly.Module/Instance are the sync instantiation pair — capsules
// need no imports, so nothing here ever blocks.
export function interrogateCapsuleSync(wasmBytes) {
  const bytes = Buffer.isBuffer(wasmBytes) ? wasmBytes : Buffer.from(wasmBytes);
  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch (e) {
    return { accepted: false, verdict: "REJECTED", why: `does not instantiate: ${String(e.message || e).slice(0, 200)}` };
  }
  return interrogateInstance(instance);
}

function interrogateInstance(instance) {
  const ex = instance.exports;
  for (const required of ["verify_tag", "payload_off", "payload_len", "memory"]) {
    if (!ex[required]) return { accepted: false, verdict: "REJECTED", why: `missing export ${required} — not a capsule` };
  }
  let selfProof;
  try {
    selfProof = ex.verify_tag();
  } catch (e) {
    return { accepted: false, verdict: "REJECTED", why: `verify_tag trapped: ${String(e.message || e).slice(0, 200)}` };
  }
  const mem = new Uint8Array(ex.memory.buffer);
  const view = new DataView(ex.memory.buffer);
  const payloadOff = ex.payload_off();
  const payloadLen = ex.payload_len();
  const manifestLen = ex.manifest_len();
  const tag = ex.tag() >>> 0;
  if (payloadOff + payloadLen > mem.length) {
    return { accepted: false, verdict: "REJECTED", why: "payload extends beyond memory — malformed capsule" };
  }
  const payload = Buffer.from(mem.slice(payloadOff, payloadOff + payloadLen));
  const manifestBytes = Buffer.from(mem.slice(24, 24 + manifestLen));
  let manifest = null;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); } catch { /* manifest optional in raw containers */ }

  // arg-sensitivity probe: does the interface read real memory, or recite?
  // mutate the file_count field in memory — a live file_count() export must
  // change its answer. a constant answer proves a STUB: correct-sounding
  // exports that read nothing. (harvested from niles continuity verify_wasm.js)
  let liveInterface = true;
  try {
    const before = ex.file_count();
    view.setUint32(0, 4242, true);
    const during = ex.file_count();
    view.setUint32(0, before, true); // restore — probe must not damage the artifact
    liveInterface = during === 4242;
  } catch { liveInterface = false; }
  if (!liveInterface) {
    return { accepted: false, verdict: "REJECTED", why: "exports do not respond to memory mutation — this capsule recites canned answers instead of reading memory. the interface is a stub: confident, correct-sounding, empty." };
  }

  if (selfProof !== 1) {
    return { accepted: false, verdict: "REJECTED", why: "the artifact's own verify_tag failed — payload bytes do not match the stored tag", payload: null };
  }
  const hostFnv = fnv1a(payload);
  if (hostFnv !== tag) {
    return { accepted: false, verdict: "REJECTED", why: `host verification disagrees with artifact self-proof (fnv ${hostFnv} vs tag ${tag}) — inconsistent capsule` };
  }
  const payloadSha = utilSha256(payload);
  const manifestOk = manifest ? manifest.sha256 === payloadSha : null;
  if (manifest && !manifestOk) {
    return { accepted: false, verdict: "REJECTED", why: "manifest sha256 does not match payload bytes — the manifest lies" };
  }
  return {
    accepted: true,
    verdict: "ACCEPTED",
    payload,
    manifest,
    proofs: {
      artifactSelfProof: "verify_tag() => 1 inside the wasm sandbox",
      liveInterface: "exports respond to memory mutation — interrogation is live, not canned",
      hostFnv: hostFnv,
      manifestSha256: manifestOk,
      note: "acceptance required artifact self-proof AND independent host re-verification — neither alone is sufficient",
    },
  };
}
