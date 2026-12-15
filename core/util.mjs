import crypto from "node:crypto";

export function canonical(value) {
  if (value === null || typeof value === "number" || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  throw Error("Value is not canonical JSON");
}

export function sha256(value) {
  const data = Buffer.isBuffer(value)
    ? value
    : Buffer.from(typeof value === "string" ? value : canonical(value));
  return crypto.createHash("sha256").update(data).digest("hex");
}

export const json = (value) => JSON.stringify(value, null, 2);
export const compact = (value) => JSON.stringify(value);
export const uuid = () => crypto.randomUUID();
export const now = () => Date.now();
export const iso = () => new Date().toISOString();

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function safeName(value, fallback = "artifact") {
  const clean = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return clean || fallback;
}

export function redactSecrets(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return value;
  const secret =
    /\b(?:authorization|bearer|(?:api|access|private|secret)[_ -]?key|(?:access|refresh|auth)[_ -]?token|password|passwd|secret)\b["']*[:=\s]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[A-Z0-9]{16})/i;
  if (!secret.test(text)) return value;
  return "[credential withheld]";
}

export function assertNoSecrets(value, label = "value") {
  if (redactSecrets(value) === "[credential withheld]")
    throw Error(`${label} appears to contain credentials; refusing to store it`);
  return value;
}

export function assertJsonSize(value, maxBytes, label = "value") {
  const text = canonical(value);
  if (Buffer.byteLength(text) > maxBytes)
    throw Error(`${label} exceeds ${maxBytes} bytes`);
  return text;
}

export function parseJson(text, fallback = undefined) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
