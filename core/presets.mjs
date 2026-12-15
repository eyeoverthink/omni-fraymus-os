import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonical } from "./util.mjs";

const presetRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../agents/presets");

export function loadAgentPresets(root = presetRoot) {
  if (!fs.existsSync(root)) return [];
  const presets = [];
  for (const file of fs.readdirSync(root).filter((x) => x.endsWith(".json")).sort()) {
    const body = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    if (body.schema !== "agentic-os.agent-preset/1") throw Error(`${file}: invalid preset schema`);
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(body.id || "")) throw Error(`${file}: invalid preset id`);
    if (!body.role || !body.description || !Array.isArray(body.capabilities)) throw Error(`${file}: incomplete preset`);
    if (Buffer.byteLength(canonical(body)) > 24 * 1024) throw Error(`${file}: preset too large`);
    presets.push({
      id: body.id,
      role: body.role,
      description: `${body.description} Mission: ${body.mission}`,
      capabilities: body.capabilities,
      lane: body.lane,
      defaultTools: body.defaultTools,
      preset: file,
      status: body.status || "preset",
    });
  }
  return presets;
}
