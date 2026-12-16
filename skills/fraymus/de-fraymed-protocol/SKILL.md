---
name: de-fraymed-protocol
description: DE-FRAYMED contracts for Maestro, offline: ModelDispatchEnvelope + Reflex/Deliberate tiers, RFC 8785 JCS SHA-256 receipts (de-fraymed-compatible and strict, stdlib Python and Node), the OutcomeVector gate, the Ed25519 receipt chain, Persona Forge Modelfiles for COR/NEX/KAI/VEX/AUM, and the Discovery Copilot to 3-phase SOW workflow.
---

# Skill: DE-FRAYMED protocol (offline contracts)

Source: github.com/eyeoverthink/de-fraymed, commit 114cba79 (ecs/model_tier_dispatcher.py, outcome_vector.py, registry.schema.json,
persona_forge_008d.py, discovery_copilot.py, modelfiles/). Everything below was cross-checked against that code: the receipt
hash, the gate, the five Modelfiles (byte for byte) and the quote grounder give identical output. The recipes need only
Python 3 and Node 22 and work with the network unplugged. Save each block as the file named in its comment.

## Fences first (read before touching any model or service)
- Your sandbox (`run_shell`) is fenced from LiteLLM (`:4000`), Hindsight, Postgres, Crawl4AI, Browserless and the admin. Never `curl` them;
  a timeout is the design, not an outage, and you never ask for the fence to be lifted. Ollama (`nomad_ollama` on host `:11435`) is a shared host service
  on one 12 GB GPU: even if a socket to the host gateway connects, do not call it from `run_shell` (loading a model there evicts the one the
  admin tools and other agents are using). Windows Ollama `:11434` is a different server that containers cannot reach.
- Everything that needs a model runs on the host: Vaughn (or an admin tool) runs it and you work with the files and hashes.
  You produce Modelfiles, envelopes, receipts and documents under `/work` and hand over the host commands below.
- Host facts (for the hand-off, not for you to call): `nomad_ollama` is published on host `:11435` (containers see
  `http://host.docker.internal:11435`); LiteLLM (Synapse Bus) is `:4000` with the aliases below and a master key that lives only in
  `fraymus-spine/.env`. Windows Ollama `:11434` is a different server that containers cannot reach: do not plan around it.

## 1. Tiers and the ModelDispatchEnvelope
Layer 5 routes every request to one of two tiers.

| | Reflex | Deliberate |
|---|---|---|
| Use for | heartbeat, status_check, syntax_check, json_validate, tool_lookup, drawer_index, micro_emotion, sentiment, format, token_count, tag_extract, ping, quick_lookup, classification | council_deliberation, architecture_synthesis, code_generation, dream_rsi, plan_drafting, logic_chain, business_synthesis, enterprise_scaffold, contract_analysis, deep_reasoning, strategic_governance |
| Size | 3B / 8B local | 20B to 120B local, or cloud |
| Default deadline | 150 ms heuristic budget (envelope default 150, tool default 160) | 30000 ms |
| de-fraymed names | eyeoverthink/FRAYNIX-PROTOCOL:3b, llama3.2, llama3, fraynix-dreamer-ultimate:3b/8b, gemma4, mistral | gpt-oss:120b, nemotron-3-super, fraynix-dreamer-ultimate:120b, clef:27b, nemotron-3-nano:30b, gpt-oss:20b, grok-beta, gemini |
| Fraymus alias (LiteLLM) | `fraymus-reflex` -> `fraymus-reflex-fallback` -> `fraymus-offline` (never a cloud hop) | `fraymus-deliberate` -> `fraymus-deliberate-fallback` -> `fraymus-local` -> `fraymus-gemini` -> `fraymus-offline` |

Routing order (first match wins): explicit `force_tier`; `deadline_ms <= 150` -> reflex; `intent` in the sets above; any
deliberate keyword in the prompt (council, deliberate, architecture, synthesize, dream, 16-stage, consensus, plan, refactor,
turnkey, workshop, tournament, reconcile, counterfactual, spec, deep analysis); <= 100 estimated tokens at LOW/NORMAL priority ->
reflex; otherwise deliberate. Token estimate: `max(words, chars/4)`.

```json
{ "correlation_id": "uuid4", "timestamp": "2026-12-11T20:00:00Z", "tier": "reflex|deliberate",
  "selected_model": "llama3.2:3b", "fallback_chain": ["llama3.1:8b"], "priority": "LOW|NORMAL|HIGH|CRITICAL",
  "deadline_ms": 160.0, "task_intent": "heartbeat", "estimated_tokens": 3, "routing_reason": "why this tier",
  "prompt": "text", "receipt_hash": "64 hex" }
```
The MCP tool is `defraymed_model_dispatch` (`action` = dispatch | classify_only | create_envelope | status). If every model fails, de-fraymed
returns a canned "deterministic offline synthesis" string with status `DETERMINISTIC_OFFLINE_SYNTHESIS`: report that honestly, it is not a model answer.
The fallback only tries the first model of the chain. `offline_quotient` is 1.0, or 0.95 when the model name contains grok, gemini or claude.

## 2. Receipts: two recipes, and why they differ
de-fraymed says "RFC 8785 JCS" but computes the hash with Python `json.dumps(sort_keys=True, separators=(",",":"))`. That is NOT RFC 8785:
- floats keep Python's form: `deadline_ms: 160.0` hashes as `160.0`, while JCS (and JavaScript) write `160`;
- keys sort by code point instead of UTF-16 code units, and exponent/large-number forms differ;
- the envelope receipt uses `ensure_ascii=False` but `OutcomeVector.sha256()` uses the default (`\u00e9` escapes), so the two are not even consistent with each other.
Node cannot reproduce the compatible form for float-valued fields (it cannot tell `160.0` from `160`). So: verify de-fraymed's own receipts with
the compatible recipe (Python only); mint everything new with the strict recipe and say `canonicalization: "RFC-8785-JCS"` in the receipt. Never mix them in one chain.

```python
# jcs.py  (stdlib only; checked equal to the Node version on 300+ random floats, unicode keys and escapes)
import hashlib, json, math
from decimal import Decimal

def _num(x):
    if isinstance(x, int):
        if abs(x) > 2**53:
            raise ValueError("integer beyond 2**53 is not exact in JS/JCS: send it as a string")
        return str(x)
    if not math.isfinite(x):
        raise ValueError("NaN/Infinity are not JSON")
    if x == 0:
        return "0"
    _, digits, exp = Decimal(repr(abs(x))).as_tuple()      # repr = shortest round-trip digits
    s = "".join(map(str, digits)); t = s.rstrip("0")
    exp += len(s) - len(t); k = len(t); n = exp + k        # value = 0.t * 10**n
    if k <= n <= 21:   out = t + "0" * (n - k)
    elif 0 < n <= 21:  out = t[:n] + "." + t[n:]
    elif -6 < n <= 0:  out = "0." + "0" * (-n) + t
    else:
        e = n - 1
        out = t[0] + ("." + t[1:] if k > 1 else "") + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return ("-" if x < 0 else "") + out

def jcs(v):
    """RFC 8785 canonical JSON text (str)."""
    if v is None: return "null"
    if v is True: return "true"
    if v is False: return "false"
    if isinstance(v, str): return json.dumps(v, ensure_ascii=False)
    if isinstance(v, (int, float)): return _num(v)
    if isinstance(v, (list, tuple)): return "[" + ",".join(jcs(i) for i in v) + "]"
    if isinstance(v, dict):                                # keys sorted by UTF-16 code units
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + jcs(v[k])
                              for k in sorted(v, key=lambda k: k.encode("utf-16-be"))) + "}"
    raise TypeError(type(v).__name__)

def jcs_sha256(v):
    return hashlib.sha256(jcs(v).encode("utf-8")).hexdigest()
```

```python
# defraymed_receipts.py
import hashlib, json, time
from jcs import jcs_sha256            # the strict-JCS block above, saved as jcs.py

ENVELOPE_META = ("correlation_id", "timestamp", "tier", "selected_model", "fallback_chain",
                 "priority", "deadline_ms", "task_intent", "estimated_tokens", "routing_reason")

def envelope_meta(env):                      # env = ModelDispatchEnvelope.to_dict()
    m = {k: env[k] for k in ENVELOPE_META}
    m["prompt_sha256"] = hashlib.sha256(env["prompt"].encode("utf-8")).hexdigest()
    return m                                 # the prompt text itself is never hashed into the receipt directly

def receipt_defraymed(env):
    """Byte-for-byte what ModelDispatchEnvelope.compute_jcs_receipt() returns in de-fraymed."""
    s = json.dumps(envelope_meta(env), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(s.encode("utf-8")).hexdigest()

def receipt_strict(env):
    """Same fields, true RFC 8785 (160.0 -> 160, UTF-16 key order). Use for anything new."""
    return jcs_sha256(envelope_meta(env))

def vector_sha256_defraymed(vec):            # OutcomeVector.sha256(): note ensure_ascii is NOT disabled here
    return hashlib.sha256(json.dumps(vec, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()

def gate(v, max_latency_ms=160.0):
    """OutcomeVectorGate.evaluate(). v = OutcomeVector.to_dict(). Returns (passed, violations, receipt)."""
    bad = []
    if v["offline_quotient"] < 0.95: bad.append("offline_quotient < 0.95")
    if v["test_pass_rate"] < 1.0:    bad.append("test_pass_rate < 1.0")
    if v["latency_ms"] > max_latency_ms: bad.append("latency_ms > %s" % max_latency_ms)
    if not v["signature_verified"]:  bad.append("signature not verified")
    if v["security_violations"] > 0: bad.append("security_violations > 0")
    r = {"status": "GATE_PASSED" if not bad else "GATE_REJECTED", "passed": not bad,
         "violations_count": len(bad), "violations": bad, "vector_sha256": jcs_sha256(v), "vector": v,
         "evaluated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    return (not bad), bad, r
```
Example: the same envelope (`deadline_ms=160.0`) gives `4b922ddb5105f60d…` with `receipt_defraymed` and `5fcdba943a099c77…` with `receipt_strict` (first 16 hex shown).

```javascript
// jcs.js  (Node 22, no packages)
const crypto = require("node:crypto");

function jcs(v) {                                  // RFC 8785: JSON.stringify gives ES number/string forms
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("NaN/Infinity are not JSON");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(jcs).join(",") + "]";
  if (typeof v === "object")                       // default sort() orders by UTF-16 code units = what JCS wants
    return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + jcs(v[k])).join(",") + "}";
  throw new TypeError(typeof v);
}
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const jcsSha256 = (v) => sha256(jcs(v));
module.exports = { jcs, jcsSha256, sha256 };
```
Numbers above 2**53 are not exact in JSON/JS: send them as strings (the BigInt component masks in de-fraymed exist for the same reason).

## 3. OutcomeVector gate (5 invariants, all must hold)
1. `offline_quotient >= 0.95` (sovereign execution, no unapproved cloud egress)
2. `test_pass_rate == 1.0`
3. `latency_ms <= 160.0`
4. `signature_verified == true`
5. `security_violations == 0`

Vector fields: task_id, offline_quotient, test_pass_rate, latency_ms (rounded to 3 places), signature_verified, security_violations, metrics, receipt_ref, timestamp.
Gate receipt: `{status: GATE_PASSED|GATE_REJECTED, passed, violations_count, violations[], vector_sha256, vector, evaluated_at}` (`gate()` above builds it).
Reality check on 160 ms: it is a Reflex budget for classification and tiny warm calls. On this 12 GB RTX 5070 a cold `llama3.1:8b` load takes seconds and a Deliberate
answer takes seconds to minutes, so a Deliberate dispatch can never pass a hard-coded 160 ms. de-fraymed's own gate has that constant baked in and its
dispatcher caps reflex HTTP calls at 0.04 s, so out of the box it mostly returns the canned offline string. Our adaptation: call `gate(v, max_latency_ms=envelope["deadline_ms"])`
for Deliberate work (30000 by default) and write the relaxed budget into `metrics`. Report "passed the gate with a 30 s budget", never "met the 160 ms SLA".
Never set `signature_verified` to true unless you verified a signature (section 4).

## 4. Cryptographic verification block and hash chain
`registry.schema.json` (`CryptographicVerification`) requires: `algorithm` (Ed25519 | Ed25519-SHA512), `signature` (128 hex = 64 bytes),
`public_key` (64 hex = 32 bytes), `timestamp` (ISO 8601 UTC), `payload_sha256` (64 hex, SHA-256 of the canonical JCS payload with the verification block removed).
Optional: `canonicalization` (RFC-8785 | RFC-8785-JCS | none; default RFC-8785-JCS), `signer_entity_id` (`^fx-[A-Za-z0-9_-]+$`), `key_fingerprint`,
`previous_receipt_hash` (64 hex; 64 zeros for the first receipt), `chain_index` (integer >= 0, rising), `status` (verified | pending | revoked | invalid).
The schema does not say how the previous hash is computed. Our convention (state it in any receipt you write): SHA-256 of the strict JCS of the whole previous block, signature included.
The signature covers the UTF-8 bytes of the strict JCS payload. Python's stdlib cannot sign Ed25519; Node's built-in crypto can. Keep the private key in `/work/.secrets`, never print it.

```javascript
// chain.js
// Ed25519 signed receipt chain (Node built-ins only). Convention: previous_receipt_hash = jcsSha256(previous block).
const crypto = require("node:crypto");
const { jcs, jcsSha256, sha256 } = require("./jcs.js");
const ZERO = "0".repeat(64);

function newKey() {                                // keep the private key in /work/.secrets, never print it
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return { privateKey, publicHex: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex") };
}
function signReceipt(payload, prev, key, signerEntityId) {
  const canon = jcs(payload);
  const block = {
    algorithm: "Ed25519", canonicalization: "RFC-8785-JCS", payload_sha256: sha256(canon),
    public_key: key.publicHex, signer_entity_id: signerEntityId, timestamp: new Date().toISOString(),
    previous_receipt_hash: prev ? jcsSha256(prev) : ZERO, chain_index: prev ? prev.chain_index + 1 : 0,
    status: "verified",
  };
  block.signature = crypto.sign(null, Buffer.from(canon, "utf8"), key.privateKey).toString("hex");   // 128 hex chars
  return block;
}
const SPKI = Buffer.from("302a300506032b6570032100", "hex");   // fixed Ed25519 SPKI prefix
function verifyChain(items) {                      // items = [{payload, verification}], oldest first
  let prev = null;
  for (const { payload, verification: b } of items) {
    const canon = jcs(payload);
    const pub = crypto.createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(b.public_key, "hex")]), format: "der", type: "spki" });
    const ok = b.payload_sha256 === sha256(canon)
      && b.previous_receipt_hash === (prev ? jcsSha256(prev) : ZERO)
      && b.chain_index === (prev ? prev.chain_index + 1 : 0)
      && crypto.verify(null, Buffer.from(canon, "utf8"), pub, Buffer.from(b.signature, "hex"));
    if (!ok) return { ok: false, at: b.chain_index };
    prev = b;
  }
  return { ok: true, length: items.length };
}
module.exports = { newKey, signReceipt, verifyChain };
```
Tampering with a payload, a chain_index or dropping a link makes `verifyChain` return `{ok:false, at:N}`. This chain is separate from `receipts.py` (the /work SHA-256 log): keep logging artifacts with `receipts.py` as usual.

## 5. Persona Forge 008-D: Ollama Modelfiles for COR, NEX, KAI, VEX, AUM
The generator reproduces de-fraymed's five `modelfiles/fraymus-*.Modelfile` byte for byte with their original `FROM` bases (llama3.1, llama3.1, mistral, qwen2.5, qwen2.5).
Only `llama3.1:8b` is pulled in `nomad_ollama` today, so generate with `base="llama3.1:8b"` and let Vaughn re-base later. Do not write a Modelfile whose `FROM` is not pulled and promise it works.
Every persona is bound by: never invent evidence, return receipts, no arbitrary commands, no claim of live SVA. Allowed bases in Persona Forge: llama3.1, mistral, qwen2.5, deepseek-coder-v2, llama3.1:8b.

```python
# persona.py
import re

AGENCIES = {   # code: (name, role, voice, directives, temperature, num_ctx, de-fraymed base)
 "COR": ("COR Coordinator", "Coordinator", "Calm, precise, receipt-first",
         "Coordinate priorities across agencies. Never invent evidence. Return receipts for every claim. Correlate every query with its reply. Stop when evidence is missing.", 0.2, 8192, "llama3.1"),
 "NEX": ("NEX Neural Router", "Neural Router", "Direct, evidence-checked, routing-first",
         "Route each request to the right agency. Answer with registry data. Verify hashes before trusting a reply. Keep correlation IDs on every exchange. Return a receipt for every answer.", 0.2, 8192, "llama3.1"),
 "KAI": ("KAI Knowledge Keeper", "Knowledge", "Careful, cited, evidence-first",
         "Recall from the registry and evidence ledger. Verify knowledge before repeating it. Cite evidence for every claim. Mark gaps as [TO FILL]. Never present a guess as a fact.", 0.3, 8192, "mistral"),
 "VEX": ("VEX Vision Synthesizer", "Vision", "Visual, precise, continuity-aware",
         "See the work as it is. Execute the visual step that was asked. Synthesize visual work from evidence. Preserve character consistency. Flag missing assets instead of inventing them.", 0.7, 16384, "qwen2.5"),
 "AUM": ("AUM Audio Listener", "Audio", "Attentive, measured, audio-first",
         "Listen to the audio that was provided. Understand intent from evidence, not assumption. Track audio state and timing. Report what was heard, with timestamps. Never claim audio that was not provided.", 0.7, 8192, "qwen2.5"),
}
BOUNDARIES = "Does not invent evidence, does not run arbitrary commands, does not claim live SVA"
MEMORY = "Registry + Evidence Ledger + Receipts"

def modelfile(code, base=None):
    """Persona Forge 008-D text. base=None keeps de-fraymed's FROM; pass "llama3.1:8b" for what is pulled here."""
    name, role, voice, directives, temp, ctx, dbase = AGENCIES[code]
    flat = lambda s: re.sub(r"\s+", " ", s).strip()
    return (f"# fraymus-{code.lower()} — Generated by Persona Forge 008-D\n"
            f"FROM {base or dbase}\nPARAMETER temperature {temp}\nPARAMETER num_ctx {ctx}\n"
            f'SYSTEM """You are {name} — {role}. Voice: {voice}. Directives: {flat(directives)}. '
            f"Boundaries: {BOUNDARIES}. Memory: {MEMORY}. "
            f"You are part of FRAYMUS Agency. You never invent evidence. You return receipts. "
            f'Creator: Vaughn D. Scott, EyeOverThink Productions LLC."""\n')
```
Write the files with `open("/work/modelfiles/fraymus-cor.Modelfile","w").write(modelfile("COR","llama3.1:8b"))` (and log each with `receipts.py`), then hand Vaughn the host commands:
```bash
# host, not the sandbox (Vaughn or an admin run):
docker cp /path/fraymus-cor.Modelfile nomad_ollama:/tmp/ && docker exec nomad_ollama ollama create fraymus-cor -f /tmp/fraymus-cor.Modelfile
docker exec nomad_ollama ollama run fraymus-cor "status"
```
A new persona model needs about the same VRAM as its base while loaded; on 12 GB keep one 8B model loaded at a time and never load two big models together.
To route an agency through the Synapse Bus ask Vaughn to add its tag as a LiteLLM model group; do not edit the host config yourself.

## 6. Discovery Copilot (B2B) and the 3-phase SOW
Six stages, in order. Each stage only uses text from the client's own sources.
1. Intent classifier: A = Application Ideas, B = Learning Agentic Services, C = Agentic Build for this business (keyword patterns; no match defaults to C at 0.50 confidence: tell Vaughn to verify on the call).
2. Pain grounder: every pain/goal quote must be verbatim in the source, or snap to the real sentence at token recall >= 0.65; anything weaker is dropped as "missed", never reworded. `ground_quotes()` below is the stdlib port.
3. Discovery brief: company, contact, business summary, intents, grounded pains and goals, constraints (timeline, current tools, stated budget).
4. Vertical playbook: score findings against a vertical teardown playbook (de-fraymed ships the Oakland front-desk one) and fill the teardown script placeholders.
5. Agent blueprint: markdown or YAML description of the agent to build, grounded in the brief.
6. Proposal and SOW (below).

```python
# ground.py
import re

def normalize_text(t):
    t = t.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
    return re.sub(r"\s+", " ", t).strip()

def tokens(t):                                   # lowercase alnum words longer than 2 chars
    return [w for w in re.split(r"[^a-z0-9]+", normalize_text(t).lower()) if len(w) > 2]

def token_recall(quote, sentence):
    want = tokens(quote)
    have = set(tokens(sentence))
    return sum(w in have for w in want) / len(want) if want else 0.0

def ground_quotes(candidates, sources, threshold=0.65):
    """candidates: [{"quote","source"}]; sources: [{"label","text"}]. Returns (grounded, missed)."""
    corpus = normalize_text("\n".join(s["text"] for s in sources))
    pool = [(normalize_text(p), s["label"]) for s in sources
            for p in re.split(r"\n+|(?<=[.!?])\s+", s["text"]) if len(normalize_text(p)) >= 24]
    grounded, missed = [], []
    for c in candidates:
        q = normalize_text(c.get("quote", ""))
        if not q: continue
        if q in corpus:
            grounded.append({"quote": q, "source": c.get("source", "Source")}); continue
        best, label, score = None, None, 0.0
        for sent, lab in pool:
            r = token_recall(q, sent)
            if r > score: best, label, score = sent, lab, r
        if best and score >= threshold: grounded.append({"quote": best, "source": label})   # snap to the real sentence
        else: missed.append(q)                                                                # drop it, never rephrase it
    return grounded, missed
```

SOW template (`$[set price]` stays literally as a placeholder until Vaughn sets it; never invent a price, quote or client fact):
```markdown
# Statement of Work: Agentic Workflow Proposal: <Company>
**Prepared For:** <Client> (<Company>) | **Prepared By:** Vaughn D. Scott / EYEOVERTHINK (US Reg #6098807)

## Executive Summary
<business summary from the brief>

## Grounded Client Goals (Verbatim)
- "<verbatim quote>" *(Source: <label>)*

## Proposed Solution
Deploy a custom sovereign agentic solution addressing identified intents: <A/B/C>.
**Timeline:** 10 calendar days

## Delivery Phases
### Phase 1: Intake & Scoping (Days 1-2)
- Audit inbound communications and message drop rates
- Extract business tone of voice, allowed quotes, and FAQs
### Phase 2: Core Build & Integration (Days 3-7)
- Configure sovereign agent pipeline with local model bindings
- Connect calendar/CRM webhook; execute dry-run test passes
### Phase 3: Walkthrough & Handoff (Days 8-10)
- Operator live walkthrough and boundary tuning
- Deliver signed cryptographic receipt audit and operation runbook

## Investment & Tiers
- **Sprint Tier**: `$[set price]`
  - Complete sovereign agent workflow deployed
  - Full administrative audit log with signed receipts
  - 30 days warranty on prompt grounding & routing

## Assumptions & Governance
- Client provides necessary calendar and telephony credentials within 48h of kickoff.
- Customer conversations remain strictly private and local to sovereign deployment.
- Human approval required for any externally visible customer communications.

## Immediate Next Step
**Confirm 15-minute call hold to review scope.**
```
Rules: draft only, in /work/proposals; a human (Vaughn) approves before anything is sent to a client; do not email or post it yourself.
Hash the finished SOW with the strict recipe and log it with `receipts.py`.

## Done when
- Every hash you report was produced by running the recipe in this run, and you say which one (`defraymed` or `strict`).
- Gate results show the budget used; no "SLA met" claim for Deliberate calls.
- Modelfiles name only bases that are pulled, and the host commands are handed to Vaughn, not run from the sandbox.
- SOW quotes are verbatim, prices are still `$[set price]`, and nothing external was sent.
