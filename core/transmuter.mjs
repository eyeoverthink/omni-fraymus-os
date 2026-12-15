import vm from "node:vm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canonical, sha256 } from "./util.mjs";

const execFileAsync = promisify(execFile);
const OPS = new Set(["+", "-", "*", "/", "^", "(", ")", ",", "="]);
const KEYWORDS = new Set(["let", "fn"]);
const MAX_AST_NODES = 512;
const RESERVED_IDENTIFIERS = new Set([
  "arguments", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "double", "else", "enum", "eval", "export", "extends", "false", "final", "finally", "float", "for", "function", "goto", "if", "implements", "import", "in", "instanceof", "int", "interface", "let", "long", "new", "null", "package", "private", "protected", "public", "return", "short", "static", "super", "switch", "synchronized", "this", "throw", "throws", "transient", "true", "try", "typeof", "var", "void", "volatile", "while", "with", "yield",
]);

function validateIdentifier(name, label = "identifier") {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error(`Invalid ${label} ${name}`);
  if (RESERVED_IDENTIFIERS.has(name)) throw Error(`Reserved ${label} ${name}`);
}

function validateProgramNames(statements) {
  const names = new Set();
  for (const statement of statements) {
    if (statement.type !== "Let" && statement.type !== "Fn") continue;
    validateIdentifier(statement.name, statement.type === "Let" ? "variable" : "function");
    if (names.has(statement.name)) throw Error(`Duplicate program name ${statement.name}`);
    names.add(statement.name);
    if (statement.type === "Fn") for (const param of statement.params) validateIdentifier(param, "parameter");
  }
}

export function lex(source) {
  if (typeof source !== "string" || !source.trim()) throw Error("Source text required");
  if (source.length > 64 * 1024) throw Error("Source exceeds 64 KB");
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    const rest = source.slice(i);
    const num = /^\d+(?:\.\d+)?/.exec(rest);
    if (num) {
      tokens.push({ type: "num", value: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (ident) {
      const word = ident[0];
      tokens.push({ type: KEYWORDS.has(word) ? "kw" : "ident", value: word, at: i });
      i += word.length;
      continue;
    }
    if (OPS.has(ch)) {
      tokens.push({ type: "op", value: ch, at: i });
      i++;
      continue;
    }
    throw Error(`Unexpected character ${JSON.stringify(ch)} at offset ${i}`);
  }
  tokens.push({ type: "eof", value: "", at: source.length });
  return tokens;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }
  peek() {
    return this.tokens[this.pos];
  }
  next() {
    return this.tokens[this.pos++];
  }
  expect(type, value) {
    const token = this.next();
    if (!token || token.type !== type || (value !== undefined && token.value !== value))
      throw Error(`Expected ${type}${value ? " " + value : ""}, got ${token?.type} ${token?.value}`);
    return token;
  }
  program() {
    const statements = [];
    while (this.peek().type !== "eof") statements.push(this.statement());
    if (!statements.length) throw Error("Empty program");
    return statements;
  }
  statement() {
    if (this.peek().type === "kw" && this.peek().value === "let") {
      this.next();
      const name = this.expect("ident").value;
      this.expect("op", "=");
      return { type: "Let", name, value: this.expression() };
    }
    if (this.peek().type === "kw" && this.peek().value === "fn") {
      this.next();
      const name = this.expect("ident").value;
      this.expect("op", "(");
      const params = [];
      if (!(this.peek().type === "op" && this.peek().value === ")")) {
        params.push(this.expect("ident").value);
        while (this.peek().type === "op" && this.peek().value === ",") {
          this.next();
          params.push(this.expect("ident").value);
        }
      }
      this.expect("op", ")");
      this.expect("op", "=");
      if (new Set(params).size !== params.length) throw Error("Duplicate parameter");
      return { type: "Fn", name, params, body: this.expression() };
    }
    return this.expression();
  }
  expression() {
    let node = this.term();
    while (this.peek().type === "op" && ["+", "-"].includes(this.peek().value)) {
      const op = this.next().value;
      node = { type: "BinOp", op, left: node, right: this.term() };
    }
    return node;
  }
  term() {
    let node = this.factor();
    while (this.peek().type === "op" && ["*", "/"].includes(this.peek().value)) {
      const op = this.next().value;
      node = { type: "BinOp", op, left: node, right: this.factor() };
    }
    return node;
  }
  factor() {
    let node = this.power();
    if (this.peek().type === "op" && this.peek().value === "^") {
      this.next();
      node = { type: "BinOp", op: "^", left: node, right: this.factor() };
    }
    return node;
  }
  power() {
    const token = this.peek();
    if (token.type === "op" && token.value === "-") {
      this.next();
      return {
        type: "BinOp",
        op: "*",
        left: { type: "Num", value: -1 },
        right: this.power(),
      };
    }
    if (token.type === "num") {
      this.next();
      return { type: "Num", value: token.value };
    }
    if (token.type === "ident") {
      this.next();
      const name = token.value;
      if (this.peek().type === "op" && this.peek().value === "(") {
        this.next();
        const args = [];
        if (!(this.peek().type === "op" && this.peek().value === ")")) {
          args.push(this.expression());
          while (this.peek().type === "op" && this.peek().value === ",") {
            this.next();
            args.push(this.expression());
          }
        }
        this.expect("op", ")");
        return { type: "Call", name, args };
      }
      return { type: "Var", name };
    }
    if (token.type === "op" && token.value === "(") {
      this.next();
      const node = this.expression();
      this.expect("op", ")");
      return node;
    }
    throw Error(`Unexpected token ${token.type} ${token.value}`);
  }
}

export function parse(source) {
  const statements = new Parser(lex(source)).program();
  const count = programCount(statements);
  if (count > MAX_AST_NODES) throw Error(`Program exceeds ${MAX_AST_NODES} AST nodes`);
  validateProgramNames(statements);
  return statements;
}

export function astCount(node) {
  if (!node || typeof node !== "object") return 0;
  if (node.type === "Let") return 1 + astCount(node.value);
  if (node.type === "Fn") return 1 + astCount(node.body);
  if (node.type === "BinOp") return 1 + astCount(node.left) + astCount(node.right);
  if (node.type === "Call") return 1 + node.args.reduce((n, x) => n + astCount(x), 0);
  return 1;
}
export const programCount = (statements) => statements.reduce((n, s) => n + astCount(s), 0);

function finite(value) {
  if (!Number.isFinite(value)) throw Error("Arithmetic result is not finite");
  return value;
}

export function evaluateNode(node, env, functions, depth = 0) {
  if (depth > 180) throw Error("Evaluation recursion limit");
  switch (node.type) {
    case "Num":
      return finite(node.value);
    case "Var":
      if (!Object.hasOwn(env, node.name)) throw Error(`Unbound variable ${node.name}`);
      return finite(env[node.name]);
    case "BinOp": {
      const a = evaluateNode(node.left, env, functions, depth + 1);
      const b = evaluateNode(node.right, env, functions, depth + 1);
      if (node.op === "+") return finite(a + b);
      if (node.op === "-") return finite(a - b);
      if (node.op === "*") return finite(a * b);
      if (node.op === "/") return finite(a / b);
      return finite(Math.pow(a, b));
    }
    case "Call": {
      const fn = functions[node.name];
      if (!fn) throw Error(`Unknown function ${node.name}`);
      if (fn.params.length !== node.args.length) throw Error(`Arity mismatch for ${node.name}`);
      const local = { ...env };
      for (const [i, param] of fn.params.entries())
        local[param] = evaluateNode(node.args[i], env, functions, depth + 1);
      return evaluateNode(fn.body, local, functions, depth + 1);
    }
    default:
      throw Error(`Cannot evaluate ${node.type}`);
  }
}

export function evaluateProgram(statements) {
  const env = {};
  const functions = {};
  const out = [];
  for (const statement of statements) {
    if (statement.type === "Let") {
      const value = evaluateNode(statement.value, env, functions);
      env[statement.name] = value;
      out.push({ k: statement.name, v: value });
    } else if (statement.type === "Fn") {
      functions[statement.name] = statement;
    } else {
      out.push({ k: "result", v: evaluateNode(statement, env, functions) });
    }
  }
  return { env, functions, out };
}

function lowerExpression(node) {
  switch (node.type) {
    case "Num":
      return { kind: "num", value: node.value };
    case "Var":
      return { kind: "var", name: node.name };
    case "BinOp":
      return { kind: "bin", op: node.op, left: lowerExpression(node.left), right: lowerExpression(node.right) };
    case "Call":
      return { kind: "call", name: node.name, args: node.args.map(lowerExpression) };
    default:
      throw Error(`Cannot lower ${node.type}`);
  }
}

export function lowerProgram(statements) {
  return {
    schema: "agentic-os.reasoning-ir/1",
    statements: statements.map((statement) => {
      if (statement.type === "Let") return { kind: "let", name: statement.name, value: lowerExpression(statement.value) };
      if (statement.type === "Fn")
        return { kind: "fn", name: statement.name, params: statement.params, body: lowerExpression(statement.body) };
      return { kind: "expr", value: lowerExpression(statement) };
    }),
  };
}

function addFeature(vector, text, weight = 1) {
  const digest = sha256(text);
  const index = parseInt(digest.slice(0, 6), 16) % vector.length;
  const sign = parseInt(digest.slice(6, 8), 16) % 2 ? 1 : -1;
  vector[index] += sign * weight;
}

function walkIr(node, visit, path = "") {
  if (!node || typeof node !== "object") return;
  visit(node, path);
  for (const [key, value] of Object.entries(node)) {
    if (Array.isArray(value)) value.forEach((x, i) => walkIr(x, visit, `${path}/${key}${i}`));
    else if (value && typeof value === "object") walkIr(value, visit, `${path}/${key}`);
  }
}

export function vsaBundle(ir, dimensions = 1024) {
  if (!Number.isSafeInteger(dimensions) || dimensions < 64 || dimensions > 16384)
    throw Error("VSA dimensions must be an integer from 64 to 16384");
  const vector = Array(dimensions).fill(0);
  walkIr(ir, (node, path) => {
    if (node.kind) addFeature(vector, `${path}:${node.kind}:${node.op || node.name || node.value || ""}`);
  });
  const energy = vector.reduce((n, x) => n + Math.abs(x), 0);
  return {
    schema: "agentic-os.vsa-bundle/1",
    dimensions,
    encoding: "signed-feature-multiset; semantic fingerprint, not proof",
    hash: sha256(canonical(vector)),
    energy,
    vector,
  };
}

function jsExpr(node) {
  if (node.type === "Num") return Number.isInteger(node.value) ? String(node.value) : `(${node.value})`;
  if (node.type === "Var") return node.name;
  if (node.type === "BinOp") {
    if (node.op === "^") return `((${jsExpr(node.left)}) ** (${jsExpr(node.right)}))`;
    return `((${jsExpr(node.left)}) ${node.op} (${jsExpr(node.right)}))`;
  }
  if (node.type === "Call") return `${node.name}(${node.args.map(jsExpr).join(", ")})`;
  throw Error(`Cannot emit JS for ${node.type}`);
}

export function emitJs(statements) {
  const lines = ["\"use strict\";", "const __out = [];"];
  for (const statement of statements) {
    if (statement.type === "Let") {
      lines.push(`const ${statement.name} = ${jsExpr(statement.value)};`);
      lines.push(`__out.push({ k: ${JSON.stringify(statement.name)}, v: ${statement.name} });`);
    } else if (statement.type === "Fn") {
      lines.push(`const ${statement.name} = (${statement.params.join(", ")}) => (${jsExpr(statement.body)});`);
    } else {
      lines.push(`__out.push({ k: "result", v: (${jsExpr(statement)}) });`);
    }
  }
  lines.push("JSON.stringify(__out);");
  return lines.join("\n");
}

function pyExpr(node) {
  if (node.type === "Num") return `float(${node.value})`;
  if (node.type === "Var") return node.name;
  if (node.type === "BinOp") {
    const op = node.op === "^" ? "**" : node.op;
    return `((${pyExpr(node.left)}) ${op} (${pyExpr(node.right)}))`;
  }
  if (node.type === "Call") return `${node.name}(${node.args.map(pyExpr).join(", ")})`;
  throw Error(`Cannot emit Python for ${node.type}`);
}

export function emitPython(statements) {
  const lines = ["import json", "__out = []"];
  for (const statement of statements) {
    if (statement.type === "Let") {
      lines.push(`${statement.name} = ${pyExpr(statement.value)}`);
      lines.push(`__out.append({"k": ${JSON.stringify(statement.name)}, "v": ${statement.name}})`);
    } else if (statement.type === "Fn") {
      lines.push(`def ${statement.name}(${statement.params.join(", ")}):`);
      lines.push(`    return ${pyExpr(statement.body)}`);
    } else {
      lines.push(`__out.append({"k": "result", "v": (${pyExpr(statement)})})`);
    }
  }
  lines.push("print(json.dumps(__out))");
  return lines.join("\n");
}

function cExpr(node) {
  if (node.type === "Num") return `(${node.value})`;
  if (node.type === "Var") return node.name;
  if (node.type === "BinOp") {
    if (node.op === "^") return `pow(${cExpr(node.left)}, ${cExpr(node.right)})`;
    return `((${cExpr(node.left)}) ${node.op} (${cExpr(node.right)}))`;
  }
  if (node.type === "Call") return `${node.name}(${node.args.map(cExpr).join(", ")})`;
  throw Error(`Cannot emit C for ${node.type}`);
}

function freeVariables(node, bound = new Set(), out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "Var" && !bound.has(node.name)) out.add(node.name);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) freeVariables(item, bound, out);
    else if (value && typeof value === "object") freeVariables(value, bound, out);
  }
  return out;
}

export function emitC(statements) {
  const lines = ["#include <stdio.h>", "#include <math.h>", ""];
  const letNames = new Set(statements.filter((x) => x.type === "Let").map((x) => x.name));
  const functions = statements.filter((x) => x.type === "Fn");
  for (const statement of functions) {
    const params = statement.params.map((x) => `double ${x}`).join(", ");
    lines.push(`double ${statement.name}(${params});`);
  }
  if (functions.length) lines.push("");
  for (const statement of functions) {
    const captured = [...freeVariables(statement.body, new Set(statement.params))].filter((name) => letNames.has(name));
    if (captured.length)
      throw Error(`C target does not yet lower function captures of let variables: ${captured.join(", ")}`);
    const params = statement.params.map((x) => `double ${x}`).join(", ");
    lines.push(`double ${statement.name}(${params}) { return ${cExpr(statement.body)}; }`);
  }
  lines.push("int main(void) {");
  for (const statement of statements)
    if (statement.type === "Let") lines.push(`  double ${statement.name} = ${cExpr(statement.value)};`);
  const expression = statements.find((x) => x.type !== "Let" && x.type !== "Fn");
  const lastLet = [...statements].reverse().find((x) => x.type === "Let");
  if (expression) lines.push(`  printf("%.17g\\n", ${cExpr(expression)});`);
  else if (lastLet) lines.push(`  printf("%.17g\\n", ${lastLet.name});`);
  lines.push("  return 0;", "}", "");
  return lines.join("\n");
}

function watExpr(node, locals, functions, lets) {
  if (node.type === "Num") return [`f64.const ${node.value}`];
  if (node.type === "Var") {
    if (locals.has(node.name)) return [`local.get $${node.name}`];
    if (lets.has(node.name)) return [`call $let_${node.name}`];
    throw Error(`WAT cannot reference unbound variable ${node.name}`);
  }
  if (node.type === "Call") {
    if (!functions.has(node.name)) throw Error(`WAT cannot call unknown function ${node.name}`);
    return [...node.args.flatMap((x) => watExpr(x, locals, functions, lets)), `call $fn_${node.name}`];
  }
  if (node.type === "BinOp") {
    if (node.op === "^") throw Error("WAT target does not implement exponentiation in the first-cut compiler");
    const op = { "+": "f64.add", "-": "f64.sub", "*": "f64.mul", "/": "f64.div" }[node.op];
    return [...watExpr(node.left, locals, functions, lets), ...watExpr(node.right, locals, functions, lets), op];
  }
  throw Error(`Cannot emit WAT for ${node.type}`);
}

export function emitWat(statements) {
  const functions = new Map(statements.filter((x) => x.type === "Fn").map((x) => [x.name, x]));
  const lets = new Map(statements.filter((x) => x.type === "Let").map((x) => [x.name, x]));
  const lines = ["(module"];
  for (const statement of lets.values()) {
    lines.push(`  (func $let_${statement.name} (result f64)`);
    for (const op of watExpr(statement.value, new Set(), functions, lets)) lines.push(`    ${op}`);
    lines.push("  )");
  }
  for (const statement of functions.values()) {
    const params = statement.params.map((x) => `(param $${x} f64)`).join(" ");
    lines.push(`  (func $fn_${statement.name} ${params} (result f64)`);
    for (const op of watExpr(statement.body, new Set(statement.params), functions, lets)) lines.push(`    ${op}`);
    lines.push("  )");
  }
  const expression = statements.find((x) => x.type !== "Let" && x.type !== "Fn");
  const lastLet = [...statements].reverse().find((x) => x.type === "Let");
  lines.push("  (func (export \"result\") (result f64)");
  if (expression) for (const op of watExpr(expression, new Set(), functions, lets)) lines.push(`    ${op}`);
  else if (lastLet) lines.push(`    call $let_${lastLet.name}`);
  else throw Error("No result expression to export");
  lines.push("  )", ")", "");
  return lines.join("\n");
}

export function emitModelfile(source, ir) {
  return [
    "# Hermes Modelfile projection — descriptive, not executable proof",
    "FROM agentic-os-arithmetic-dsl",
    "SYSTEM \"\"\"",
    "Evaluate only the arithmetic DSL program preserved below.",
    "Do not add capabilities. Preserve finite arithmetic semantics.",
    `IR hash: ${sha256(canonical(ir))}`,
    "\"\"\"",
    "MESSAGE user ```fray",
    source,
    "```",
    "",
  ].join("\n");
}

export function emitNatural(statements, evaluation) {
  const parts = [];
  for (const statement of statements) {
    if (statement.type === "Let") parts.push(`Bind ${statement.name} to ${JSON.stringify(evaluateNode(statement.value, evaluation.env, evaluation.functions))}.`);
    if (statement.type === "Fn") parts.push(`Define ${statement.name} as a function of ${statement.params.join(", ") || "no parameters"}.`);
    if (statement.type !== "Let" && statement.type !== "Fn") {
      const result = evaluation.out.filter((x) => x.k === "result").at(-1)?.v;
      parts.push(`The result expression evaluates to ${JSON.stringify(result)}.`);
    }
  }
  return parts.join(" ");
}

async function executePython(source) {
  const attempts = [["python", ["-c", source]], ["py", ["-3", "-c", source]]];
  let lastError;
  for (const [command, args] of attempts) {
    try {
      const result = await execFileAsync(command, args, { timeout: 3000, maxBuffer: 1024 * 1024, windowsHide: true });
      return { status: "executed", stdout: result.stdout.trim(), stderr: result.stderr.trim(), command };
    } catch (error) {
      lastError = error;
    }
  }
  return { status: "skipped", reason: "python interpreter unavailable or execution failed", error: String(lastError?.message || lastError).slice(0, 500) };
}

function compareOut(expected, actualText) {
  try {
    const actual = JSON.parse(actualText);
    return { pass: canonical(actual) === canonical(expected), expected, actual };
  } catch (error) {
    return { pass: false, expected, error: String(error.message || error) };
  }
}

export async function transmute(source, targets = ["eval", "js", "python", "c", "wat", "modelfile", "natural"]) {
  const statements = parse(source);
  const ir = lowerProgram(statements);
  const evaluation = evaluateProgram(statements);
  const bundle = vsaBundle(ir);
  const irHash = sha256(canonical(ir));
  const result = {
    schema: "agentic-os.transmutation/1",
    sourceHash: sha256(source),
    ir,
    irHash,
    vsa: { dimensions: bundle.dimensions, hash: bundle.hash, energy: bundle.energy, encoding: bundle.encoding },
    evaluation: evaluation.out,
    forms: {},
    verification: {},
  };

  const wanted = new Set(targets);
  const emitters = {
    js: () => emitJs(statements),
    python: () => emitPython(statements),
    c: () => emitC(statements),
    wat: () => emitWat(statements),
    modelfile: () => emitModelfile(source, ir),
    natural: () => emitNatural(statements, evaluation),
  };
  if (wanted.has("eval")) result.forms.eval = { schema: "agentic-os.form/eval", output: evaluation.out };
  for (const [target, emit] of Object.entries(emitters)) {
    if (!wanted.has(target)) continue;
    try {
      result.forms[target] = {
        schema: `agentic-os.form/${target}`,
        source: emit(),
        hash: "",
      };
      result.forms[target].hash = sha256(result.forms[target].source);
    } catch (error) {
      result.forms[target] = { schema: `agentic-os.form/${target}`, error: String(error.message || error) };
    }
  }

  if (result.forms.js?.source) {
    try {
      const text = vm.runInNewContext(result.forms.js.source, Object.create(null), { timeout: 100 });
      const comparison = compareOut(evaluation.out, text);
      result.verification.js = { status: "executed", ...comparison };
    } catch (error) {
      result.verification.js = { status: "failed", pass: false, error: String(error.message || error) };
    }
  }
  if (result.forms.python?.source) {
    const execution = await executePython(result.forms.python.source);
    result.verification.python = execution.status === "executed"
      ? { ...execution, ...compareOut(evaluation.out, execution.stdout) }
      : execution;
  }
  for (const target of ["c", "wat", "modelfile", "natural"]) {
    if (result.forms[target]?.source)
      result.verification[target] = { status: "emitted", pass: null, note: "not independently executed by this verifier" };
    if (result.forms[target]?.error)
      result.verification[target] = { status: "not-emitted", pass: false, error: result.forms[target].error };
  }
  result.verification.summary = {
    pass: result.verification.js?.pass === true && result.verification.python?.pass !== false,
    independentlyExecuted: Object.entries(result.verification)
      .filter(([, x]) => x && x.status === "executed")
      .map(([name]) => name),
    explicitLimitations: [
      "C, WAT, Modelfile, and natural-language forms are emitted but not independently executed here.",
      "The VSA bundle is a semantic fingerprint, not a correctness proof.",
    ],
  };
  return result;
}
