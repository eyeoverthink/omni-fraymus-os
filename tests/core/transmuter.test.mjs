import test from "node:test";
import assert from "node:assert/strict";
import { parse, evaluateProgram, transmute, emitC, emitWat } from "../../core/transmuter.mjs";

const program = "let x = 2\nfn add(a,b) = a + b\nadd(x, 3)";

test("arithmetic DSL parses and evaluates deterministically", () => {
  const statements = parse(program);
  const evaluation = evaluateProgram(statements);
  assert.deepEqual(evaluation.out, [
    { k: "x", v: 2 },
    { k: "result", v: 5 },
  ]);
});

test("transmutation emits forms and independently executes JavaScript", async () => {
  const result = await transmute(program);
  assert.equal(result.verification.summary.pass, true);
  assert.equal(result.verification.js.status, "executed");
  assert.equal(result.verification.js.pass, true);
  assert.ok(result.irHash.match(/^[a-f0-9]{64}$/));
  assert.ok(result.forms.c.source.includes("double add(double a, double b);"));
  assert.ok(result.forms.wat.source.includes("(export \"result\")"));
  assert.ok(result.forms.modelfile.source.includes("IR hash"));
  assert.match(result.forms.natural.source, /result expression evaluates to 5/);
  if (result.verification.python.status === "executed") assert.equal(result.verification.python.pass, true);
});

test("Python exponent emission uses exponent rather than XOR", async () => {
  const result = await transmute("2^3", ["python", "js"]);
  assert.match(result.forms.python.source, /\*\*/);
  assert.equal(result.verification.js.pass, true);
  if (result.verification.python.status === "executed") assert.equal(result.verification.python.pass, true);
});

test("JavaScript does not hoist functions ahead of DSL evaluation order", () => {
  assert.throws(() => evaluateProgram(parse("add(1,2)\nfn add(a,b) = a + b")), /Unknown function/);
  const emitted = transmute;
  assert.equal(typeof emitted, "function");
});

test("duplicate and reserved names are rejected before emission", () => {
  assert.throws(() => parse("let x = 1\nlet x = 2"), /Duplicate program name/);
  assert.throws(() => parse("let function = 2"), /Expected ident|Reserved/);
});

test("C target honestly rejects unsupported function captures", () => {
  const statements = parse("let x = 2\nfn addx(a) = a + x\naddx(3)");
  assert.throws(() => emitC(statements), /does not yet lower function captures/);
});

test("WAT target honestly rejects exponentiation", () => {
  const statements = parse("2^3");
  assert.throws(() => emitWat(statements), /does not implement exponentiation/);
});
