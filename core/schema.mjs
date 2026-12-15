// Small dependency-free validation layer. It is intentionally narrower than zod:
// schemas are serializable enough to expose as tool contracts, and validation
// errors carry stable machine-readable paths.
const make = (kind, extra = {}) => ({ kind, ...extra });
export const t = {
  any: () => make("any"),
  string: (o = {}) => make("string", o),
  number: (o = {}) => make("number", o),
  integer: (o = {}) => make("integer", o),
  boolean: () => make("boolean"),
  literal: (value) => make("literal", { value }),
  enum: (values) => make("enum", { values }),
  array: (items, o = {}) => make("array", { items, ...o }),
  object: (shape, o = {}) => make("object", { shape, strict: o.strict !== false, ...o }),
  record: (values) => make("record", { values }),
  optional: (inner) => make("optional", { inner }),
  hash: () => make("string", { pattern: /^[a-f0-9]{64}$/, min: 64, max: 64 }),
  id: () => make("string", { pattern: /^[A-Za-z0-9_.:-]{1,100}$/, min: 1, max: 100 }),
};

function re(pattern) {
  return pattern instanceof RegExp ? pattern : new RegExp(pattern);
}

export function validate(schema, value, path = "input") {
  if (!schema || schema.kind === "any") return value;
  const fail = (message) => {
    const err = Error(`${path}: ${message}`);
    err.path = path;
    err.schemaKind = schema.kind;
    throw err;
  };
  switch (schema.kind) {
    case "optional":
      return value === undefined ? value : validate(schema.inner, value, path);
    case "string": {
      if (typeof value !== "string") fail("expected string");
      if (schema.min !== undefined && value.length < schema.min) fail(`minimum length ${schema.min}`);
      if (schema.max !== undefined && value.length > schema.max) fail(`maximum length ${schema.max}`);
      if (schema.pattern && !re(schema.pattern).test(value)) fail("invalid format");
      return value;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) fail("expected finite number");
      if (schema.min !== undefined && value < schema.min) fail(`minimum ${schema.min}`);
      if (schema.max !== undefined && value > schema.max) fail(`maximum ${schema.max}`);
      return value;
    }
    case "integer": {
      if (!Number.isSafeInteger(value)) fail("expected safe integer");
      if (schema.min !== undefined && value < schema.min) fail(`minimum ${schema.min}`);
      if (schema.max !== undefined && value > schema.max) fail(`maximum ${schema.max}`);
      return value;
    }
    case "boolean":
      if (typeof value !== "boolean") fail("expected boolean");
      return value;
    case "literal":
      if (value !== schema.value) fail(`expected literal ${JSON.stringify(schema.value)}`);
      return value;
    case "enum":
      if (!schema.values.includes(value)) fail(`expected one of ${schema.values.join(", ")}`);
      return value;
    case "array": {
      if (!Array.isArray(value)) fail("expected array");
      if (schema.min !== undefined && value.length < schema.min) fail(`minimum ${schema.min} items`);
      if (schema.max !== undefined && value.length > schema.max) fail(`maximum ${schema.max} items`);
      return value.map((x, i) => validate(schema.items, x, `${path}[${i}]`));
    }
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) fail("expected object");
      const keys = Object.keys(schema.shape);
      for (const key of keys) {
        const inner = schema.shape[key];
        if (value[key] === undefined && inner.kind !== "optional") fail(`missing ${key}`);
        if (value[key] !== undefined) validate(inner, value[key], `${path}.${key}`);
      }
      if (schema.strict)
        for (const key of Object.keys(value))
          if (!Object.hasOwn(schema.shape, key)) fail(`unexpected field ${key}`);
      return value;
    }
    case "record": {
      if (!value || typeof value !== "object" || Array.isArray(value)) fail("expected record");
      for (const [k, x] of Object.entries(value)) validate(schema.values, x, `${path}.${k}`);
      return value;
    }
    default:
      throw Error(`Unknown schema kind ${schema.kind}`);
  }
}

export function toJSONSchema(schema) {
  if (!schema || schema.kind === "any") return {};
  switch (schema.kind) {
    case "optional":
      return toJSONSchema(schema.inner);
    case "string": {
      const out = { type: "string" };
      if (schema.min !== undefined) out.minLength = schema.min;
      if (schema.max !== undefined) out.maxLength = schema.max;
      if (schema.pattern) out.pattern = schema.pattern.source || String(schema.pattern);
      return out;
    }
    case "number":
    case "integer": {
      const out = { type: schema.kind === "integer" ? "integer" : "number" };
      if (schema.min !== undefined) out.minimum = schema.min;
      if (schema.max !== undefined) out.maximum = schema.max;
      return out;
    }
    case "boolean":
      return { type: "boolean" };
    case "literal":
      return { const: schema.value };
    case "enum":
      return { enum: schema.values };
    case "array": {
      const out = { type: "array", items: toJSONSchema(schema.items) };
      if (schema.min !== undefined) out.minItems = schema.min;
      if (schema.max !== undefined) out.maxItems = schema.max;
      return out;
    }
    case "object":
      return {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(schema.shape).map(([k, v]) => [k, toJSONSchema(v)]),
        ),
        required: Object.entries(schema.shape)
          .filter(([, v]) => v.kind !== "optional")
          .map(([k]) => k),
        additionalProperties: !schema.strict,
      };
    case "record":
      return { type: "object", additionalProperties: toJSONSchema(schema.values) };
    default:
      return {};
  }
}
