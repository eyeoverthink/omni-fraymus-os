import { redactSecrets } from "./util.mjs";

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const CARD = /\b(?:\d[ -]*?){13,19}\b/;
const PHONE = /\b(?:\+?1[ -]?)?\(?\d{3}\)?[ -]\d{3}[ -]\d{4}\b/;

export function classifyPrivacy(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const redacted = redactSecrets(value);
  const reasons = [];
  if (redacted === "[credential withheld]") reasons.push("credential-like material");
  if (EMAIL.test(text)) reasons.push("email address");
  if (CARD.test(text)) reasons.push("possible payment card number");
  if (PHONE.test(text)) reasons.push("phone number");
  const classification = reasons.includes("credential-like material") ? "sealed" : reasons.length ? "private" : "public";
  return { schema: "agentic-os.privacy/1", classification, reasons, cloudAllowed: classification === "public", externalAllowed: classification === "public" };
}
