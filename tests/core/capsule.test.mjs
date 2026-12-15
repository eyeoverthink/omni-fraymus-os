// capsule attack tests — the medium performs the proof, the host re-proves it,
// and every tampering rejects loudly. there are no silent failure modes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.AGENTIC_OS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agentic-os-capsule-test-"));

const { frameCapsule, interrogateCapsule, buildModule, fnv1a } = await import("../../core/wasmcapsule.mjs");
const { sendArtifact, receiveArtifact, verifyChain } = await import("../../core/bus.mjs");
const { registerAgent } = await import("../../core/agents.mjs");

function reg(id) { registerAgent({ id, role: "capsule-test" }); }

test("honest capsule: frame → interrogate → ACCEPTED with byte-exact payload", async () => {
  const payload = "transmutation communication: the artifact IS the meaning";
  const framed = frameCapsule(payload, { owner: "tester" });
  const verdict = await interrogateCapsule(framed.wasm);
  assert.equal(verdict.verdict, "ACCEPTED");
  assert.equal(verdict.payload.toString(), payload);
  assert.equal(verdict.proofs.manifestSha256, true);
});

test("ATTACK: tampered payload bytes — the artifact's own proof catches it", async () => {
  const framed = frameCapsule("original honest payload", { owner: "tester" });
  const tampered = Buffer.from(framed.wasm);
  // the payload data sits near the end of the module — flip bytes there
  tampered[tampered.length - 5] ^= 0xff;
  tampered[tampered.length - 8] ^= 0xff;
  const verdict = await interrogateCapsule(tampered);
  assert.equal(verdict.verdict, "REJECTED");
  assert.match(verdict.why, /verify_tag|instantiate/i);
});

test("ATTACK: corrupted wasm does not instantiate — rejection at the door", async () => {
  const framed = frameCapsule("doomed payload", { owner: "tester" });
  const corrupted = framed.wasm.subarray(0, Math.floor(framed.wasm.length / 2));
  const verdict = await interrogateCapsule(corrupted);
  assert.equal(verdict.verdict, "REJECTED");
  assert.match(verdict.why, /instantiate/);
});

test("ATTACK: a lying manifest is caught even when the payload is intact", async () => {
  // craft a capsule whose payload is honest but whose manifest claims a
  // DIFFERENT sha256 — the metadata-forgery attack
  const payload = Buffer.from("intact payload, lying manifest");
  const fakeManifest = Buffer.from(JSON.stringify({ sha256: "0".repeat(64), count: 1, node: "forger" }));
  const wasm = buildModule(fakeManifest, payload, fnv1a(payload), 1);
  const verdict = await interrogateCapsule(wasm);
  assert.equal(verdict.verdict, "REJECTED");
  assert.match(verdict.why, /manifest lies/);
});

test("bus artifacts: signed, chained, content-addressed, execution-verified at reception", async () => {
  reg("artist-a");
  reg("critic-b");
  const sent = sendArtifact({ sender: "artist-a", recipient: "critic-b", payload: "the first transmuted message between agents", memo: "cascade-demo" });
  assert.ok(sent.capsuleHash);
  const receipt = await receiveArtifact(sent.id);
  assert.equal(receipt.verdict, "ACCEPTED");
  assert.equal(receipt.payload.toString(), "the first transmuted message between agents");
  assert.equal(receipt.sender, "artist-a");
  // and the artifact message participates in the sender's hash chain
  const chain = verifyChain("artist-a");
  assert.equal(chain.valid, true);
  assert.equal(chain.messages, 1);
});

test("ATTACK: a dangling capsule reference rejects — evidence, not silence", async () => {
  reg("sender-dangle");
  reg("recipient-dangle");
  const sent = sendArtifact({ sender: "sender-dangle", recipient: "recipient-dangle", payload: "will be orphaned" });
  // destroy the blob — simulating store loss or malicious deletion
  const { blobs } = await import("../../core/store.mjs");
  fs.unlinkSync(path.join(blobs, sent.capsuleHash));
  const receipt = await receiveArtifact(sent.id);
  assert.equal(receipt.verdict, "REJECTED");
  assert.match(receipt.why, /absent|dangling/i);
});

test("fnv1a matches the reference implementation exactly", () => {
  // known FNV-1a vectors: basis for empty, and the classic 'a' value
  assert.equal(fnv1a(Buffer.from("")), 0x811c9dc5);
  assert.equal(fnv1a(Buffer.from("a")), 0xe40c292c);
  assert.equal(fnv1a(Buffer.from("foobar")), 0xbf9cf968);
});

test("the workflow rung: capsule operations compose into a persistent rehearsed workflow", async () => {
  const { registerComponent, registerWorkflow, runWorkflow } = await import("../../core/composer.mjs");
  registerComponent({
    name: "capsule.frame",
    version: "1.0.0",
    manifest: {
      schema: "agentic-os.component/1",
      input: "string",
      output: "object",
      operation: "capsule-frame",
      description: "frame payload text as a self-verifying WASM capsule",
    },
  });
  registerComponent({
    name: "capsule.inspect",
    version: "1.0.0",
    manifest: {
      schema: "agentic-os.component/1",
      input: "object",
      output: "object",
      operation: "capsule-inspect",
      description: "execution-verified interrogation of a framed capsule",
    },
  });
  const wf = registerWorkflow({
    name: "capsule-roundtrip",
    agent: "operator",
    chain: [{ use: "capsule.frame" }, { use: "capsule.inspect" }],
    sampleInput: "workflow rehearsal sample payload",
  });
  const run = runWorkflow("capsule-roundtrip", "the cascade ascends: text in, verified artifact out");
  assert.equal(run.output.verdict, "ACCEPTED");
  assert.equal(run.output.payloadText, "the cascade ascends: text in, verified artifact out");
  assert.equal(run.trace.length, 2, "both components leave execution traces");
});

test("ATTACK: the reciting capsule — canned correct answers, no live memory reads", async () => {
  // the bluff artifact: every export returns the RIGHT constant — verify_tag
  // even returns 1 — but nothing reads memory. without the arg-sensitivity
  // probe this passes every check. with it, rejection is immediate.
  const { uleb, sleb } = await import("../../core/wasmcapsule.mjs");
  const vec = (items) => Buffer.concat([uleb(items.length), ...items]);
  const name = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([uleb(b.length), b]); };
  const section = (sid, payload) => Buffer.concat([Buffer.from([sid]), uleb(payload.length), payload]);
  const i32c = (n) => Buffer.concat([Buffer.from([0x41]), sleb(n)]);
  const END = 0x0b, I32 = 0x7f;

  // constant-returning stubs: correct answers, zero memory reads
  const names = ["file_count", "manifest_len", "payload_off", "payload_len", "tag", "verify_tag"];
  const answers = [0, 20, 24, 7, 12345, 1]; // verify_tag recites 1 — the lying self-proof
  const funcs = names.map((n, i) => [n, Buffer.concat([i32c(answers[i]), Buffer.from([END])])]);

  const types = vec([Buffer.concat([Buffer.from([0x60]), vec([]), vec([Buffer.from([I32])])])]);
  const funcSec = vec(funcs.map(() => uleb(0)));
  const memSec = vec([Buffer.concat([Buffer.from([0x01]), uleb(1), uleb(1)])]);
  const exportsSec = vec([
    ...funcs.map(([n], i) => Buffer.concat([name(n), Buffer.from([0x00]), uleb(i)])),
    Buffer.concat([name("memory"), Buffer.from([0x02]), uleb(0)]),
  ]);
  const codes = vec(funcs.map(([, body]) => {
    const entry = Buffer.concat([Buffer.from([0x00]), body]);
    return Buffer.concat([uleb(entry.length), entry]);
  }));
  const blob = Buffer.alloc(64);
  const dataSec = vec([Buffer.concat([uleb(0), i32c(0), Buffer.from([END]), vec([...blob].map((b) => Buffer.from([b])))])]);
  const stubWasm = Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    section(1, types), section(3, funcSec), section(5, memSec),
    section(7, exportsSec), section(10, codes), section(11, dataSec),
  ]);

  const verdict = await interrogateCapsule(stubWasm);
  assert.equal(verdict.verdict, "REJECTED", "the reciting capsule must be rejected");
  assert.match(verdict.why, /canned|stub|recite/i);
});

test("baseline discipline: a valid capsule still passes with the probe active", async () => {
  const framed = frameCapsule("the probe must not punish honesty", { owner: "tester" });
  const verdict = await interrogateCapsule(framed.wasm);
  assert.equal(verdict.verdict, "ACCEPTED", "live interfaces pass — the probe is precise, not blanket");
});
