// Skills: SKILL.md folders, the catalogue for the system prompt, @name mentions and read_skill.
//
// Behaviour ported from Fraymus Ultimate (the owner's code, Apache-2.0):
//   admin/app/utils/agent_tools/maestro_skills.ts  (frontmatter, symlink and size refusal, name must
//     equal the folder, @mention rules, the 32 KiB skill budget, an oversized skill refused whole)
//   admin/app/utils/agent_tools/skill_discovery.ts (name normalisation, aliases, closest-match
//     suggestions by name and description)
// Changed here: skills may sit one or two folders below `skillsDir` (skills/fraymus/<name>,
// skills/hermes/<name>); every skill is scanned by the skill guard (agent/skillguard.mjs) before it
// is catalogued or loaded, and refused on a critical or high match unless the owner lists it in
// `allowSkills`; loads and refusals are ledger records instead of workspace receipts.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { append } from "../core/ledger.mjs";
import { scanSkillDir, scanText, verdictOf, summarize, MAX_SKILL_FILE_BYTES, GUARD_VERSION } from "./skillguard.mjs";

export const MAX_SKILL_CONTEXT_BYTES = 32 * 1024;
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** YAML-ish frontmatter: top-level `key: value` lines, quotes stripped, `>`/`|` blocks joined. */
export function parseFrontmatter(text) {
  const meta = {};
  const t = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!t.startsWith("---\n")) return meta;
  const end = t.indexOf("\n---", 4);
  if (end < 0) return meta;
  const lines = t.slice(4, end).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      value = parts.join(value.startsWith(">") ? " " : "\n");
    }
    meta[m[1]] = value.replace(/^["']|["']$/g, "");
  }
  return meta;
}

/** First sentence, at most `max` characters, on one line. */
export function oneLine(text, max = 140) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  const s = m && m[1].length >= 20 ? m[1] : t;
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

/**
 * `@skill-name` tokens in one message, first-mention order, no duplicates. Ignored: fenced, indented
 * and inline code, block quotes, quoted spans, e-mail addresses and URL/path suffixes.
 */
export function findSkillMentions(message) {
  let t = String(message ?? "").replace(/\r\n?/g, "\n");
  t = t.replace(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)/g, "$1");
  t = t.split("\n").filter((l) => !/^ {4,}|^\t/.test(l) && !/^\s{0,3}>/.test(l)).join("\n");
  t = t.replace(/(`+)[\s\S]*?\1/g, " ");
  t = t.replace(/(^|[^\w\\])"(?:\\.|[^"\\\n])*"/g, "$1 ").replace(/“[^”\n]*”/g, " ");
  const out = [];
  const re = /(^|[\s(\[{])@([a-z0-9]+(?:-[a-z0-9]+)*)(?=[.,!?;:)\]}]*(?:\s|$))/g;
  for (const m of t.matchAll(re)) if (!out.includes(m[2])) out.push(m[2]);
  return out;
}

// ---------------------------------------------------------------- discovery (skill_discovery.ts)

/** Alias (normalised) -> real skill name. Only used when the target skill exists. */
export const SKILL_ALIASES = Object.freeze({
  "image-creation": "creative-media", "image-generation": "creative-media", "image-gen": "creative-media",
  "images": "creative-media", "create-image": "creative-media", "make-image": "creative-media", "comfyui": "creative-media",
  "text-to-speech": "creative-media", "tts": "creative-media", "voice": "creative-media",
  "video": "video-creation", "video-editing": "video-creation", "make-video": "video-creation",
  "video-generation": "cinema-director", "storyboard": "cinema-director", "shot-list": "cinema-director",
  "website": "web-builder", "web-development": "web-builder", "github": "github-ops", "git": "github-ops",
  "memory": "hindsight-memory", "research": "deep-research-crawl4ai", "web-research": "deep-research-crawl4ai",
  "debugging": "systematic-debugging", "testing": "tdd-and-verification", "tdd": "tdd-and-verification",
  "install": "self-install", "create-skill": "skill-creator", "new-skill": "skill-creator",
  "fine-tuning": "training-unsloth", "training": "training-unsloth", "documents": "local-documents",
  "dashboard": "canvas-dashboards", "scheduling": "routines-and-watchers", "security": "security-hygiene",
  "notes": "obsidian", "citations": "grounded-citations", "map": "maps", "youtube": "youtube-content",
});

export function normalizeSkillName(raw) {
  return String(raw ?? "").trim().toLowerCase().replace(/^@/, "")
    .replace(/^(?:\/work|\/workspace)?\/?skills\//, "").replace(/\/skill\.md$/, "")
    .replace(/^(?:functions|function|tools|tool|default_api)[.:]/, "")
    .replace(/[_\s./]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const STOP = new Set(["the", "and", "for", "with", "from", "into", "your", "this", "that", "skill", "tool", "tools", "make", "use"]);
const words = (s) => String(s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
const stem = (w) => w.slice(0, Math.min(5, w.length));
function nameSimilarity(a, b) {
  if (!a || !b) return 0;
  let s = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  if (a.length >= 4 && (b.includes(a) || a.includes(b))) s = Math.max(s, 0.75);
  return s;
}
function wordOverlap(q, entry) {
  const qw = words(q);
  if (!qw.length) return 0;
  const have = new Set(words(entry.name + " " + entry.description).map(stem));
  return qw.filter((w) => have.has(stem(w))).length / qw.length;
}

/** Closest skills to an unknown name, by name similarity, alias names and description words. */
export function suggestSkills(raw, entries, limit = 3) {
  const q = normalizeSkillName(raw);
  if (!q) return [];
  const best = new Map();
  const offer = (e, score, via) => { const cur = best.get(e.name); if (!cur || score > cur.score) best.set(e.name, { name: e.name, description: e.description, score, ...(via ? { via } : {}) }); };
  for (const e of entries) offer(e, Math.max(nameSimilarity(q, e.name), 0.7 * wordOverlap(q, e)));
  for (const [alias, target] of Object.entries(SKILL_ALIASES)) {
    const e = entries.find((x) => x.name === target);
    if (e) offer(e, nameSimilarity(q, alias) * 0.98, alias);
  }
  return [...best.values()].filter((s) => s.score >= 0.4).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

// ---------------------------------------------------------------- the catalogue

function findSkillDirs(root, depth, out, notes) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(root, e.name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) {
      if (fs.existsSync(path.join(full, "SKILL.md"))) notes.push({ name: e.name, dir: full, reason: "the skill folder is a symbolic link" });
      continue;
    }
    if (!st.isDirectory()) continue;
    if (fs.existsSync(path.join(full, "SKILL.md"))) out.push(full);
    else if (depth > 0) findSkillDirs(full, depth - 1, out, notes);
  }
}

/**
 * Load the catalogue from `skillsDir`. Returns an object with the catalogued skills, the refused
 * ones (with reasons and guard findings), and the operations the runtime needs.
 */
export function loadSkills({ skillsDir, allowSkills = [], depth = 2, record = true } = {}) {
  const allow = new Set(allowSkills);
  const skills = new Map();
  const refused = [];
  const refuse = (entry) => {
    refused.push(entry);
    if (record) append("agent.skill.refused", "kernel", { name: entry.name, reason: entry.reason.slice(0, 500), guard: GUARD_VERSION });
  };

  if (skillsDir && fs.existsSync(skillsDir)) {
    const dirs = [];
    const notes = [];
    findSkillDirs(path.resolve(skillsDir), depth, dirs, notes);
    for (const n of notes) refuse({ ...n, findings: [] });
    for (const dir of dirs) {
      const name = path.basename(dir);
      const file = path.join(dir, "SKILL.md");
      if (!SKILL_NAME_RE.test(name) || name.length > 64) { refuse({ name, dir, reason: "folder name is not a lowercase kebab-case skill name", findings: [] }); continue; }
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) { refuse({ name, dir, reason: "SKILL.md is not a regular file (symbolic links are refused)", findings: [] }); continue; }
      if (st.size > MAX_SKILL_FILE_BYTES) { refuse({ name, dir, reason: `SKILL.md is ${st.size} bytes, over 1 MB`, findings: [] }); continue; }
      const buf = fs.readFileSync(file);
      const text = buf.toString("utf8");
      const meta = parseFrontmatter(text);
      if (meta.name !== name) { refuse({ name, dir, reason: `frontmatter name ${JSON.stringify(meta.name ?? null)} does not equal the folder name`, findings: [] }); continue; }
      if (skills.has(name)) { refuse({ name, dir, reason: `a skill named ${name} is already loaded from ${skills.get(name).dir}`, findings: [] }); continue; }
      const scan = scanSkillDir(dir);
      if (scan.verdict !== "safe" && !allow.has(name)) {
        refuse({ name, dir, reason: `skill guard: ${scan.verdict} (${summarize(scan.findings)})`, verdict: scan.verdict, findings: scan.findings });
        continue;
      }
      skills.set(name, {
        name, dir, file, description: meta.description ?? "", userInvocable: meta["user-invocable"] !== "false",
        sha256: sha256(buf), bytes: buf.length, verdict: scan.verdict, allowedByOwner: scan.verdict !== "safe",
        findings: scan.findings.filter((f) => f.severity === "critical" || f.severity === "high"),
      });
    }
  }

  const list = () => [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));

  /** Read a catalogued skill fresh from disk, re-checking it; null with a reason when refused. */
  function readFresh(name) {
    const s = skills.get(name);
    if (!s) return { error: `no skill named ${name}` };
    const st = fs.lstatSync(s.file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return { error: `skill ${name} is no longer a regular file` };
    if (st.size > MAX_SKILL_FILE_BYTES) return { error: `skill ${name} is over 1 MB` };
    const buf = fs.readFileSync(s.file);
    const hash = sha256(buf);
    if (hash !== s.sha256 && !allow.has(name)) {
      // changed since the catalogue was built: scan again before loading it
      const findings = scanText(buf.toString("utf8"), "SKILL.md");
      const verdict = verdictOf(findings);
      if (verdict !== "safe") {
        if (record) append("agent.skill.refused", "kernel", { name, reason: `changed on disk; skill guard: ${verdict}`, guard: GUARD_VERSION });
        return { error: `skill ${name} changed on disk and the skill guard refused it (${verdict}: ${summarize(findings)})` };
      }
    }
    return { text: buf.toString("utf8"), sha256: hash, bytes: buf.length };
  }

  /** The catalogue lines for the system prompt: "- name: description", one line each. */
  function catalogueText() {
    return list().map((s) => `- ${s.name}: ${oneLine(s.description)}`).join("\n");
  }

  /** Resolve what a model asked for: exact name, alias, or unknown with suggestions. */
  function resolve(raw) {
    const n = normalizeSkillName(raw);
    if (skills.has(n)) return { name: n, via: "exact" };
    const target = SKILL_ALIASES[n];
    if (target && skills.has(target)) return { name: target, via: "alias" };
    const refusal = refused.find((r) => r.name === n);
    return { name: null, asked: n, refusal };
  }

  /** read_skill's answer, as text for the model. */
  function read(raw, { actor = "kernel" } = {}) {
    const asked = String(raw ?? "").trim();
    const r = resolve(asked);
    if (!r.name) {
      if (r.refusal) return `Skill "${r.asked}" exists but was refused and cannot be loaded: ${r.refusal.reason}`;
      const hits = suggestSkills(asked, list(), 3);
      return `No skill named "${r.asked || asked}".` + (hits.length
        ? ` Closest matches:\n${hits.map((h) => `- ${h.name}: ${oneLine(h.description)} (read_skill("${h.name}"))`).join("\n")}`
        : " Nothing close.") + `\nSkills: ${list().map((s) => s.name).join(", ") || "(none)"}.`;
    }
    const loaded = readFresh(r.name);
    if (loaded.error) return `Skill ${r.name} was not loaded: ${loaded.error}`;
    if (loaded.bytes > MAX_SKILL_CONTEXT_BYTES) return `Skill ${r.name} is ${loaded.bytes} bytes, over the ${MAX_SKILL_CONTEXT_BYTES / 1024} KiB skill limit; not loaded.`;
    if (record) append("agent.skill.load", /^[A-Za-z0-9_.:-]{1,80}$/.test(actor) ? actor : "kernel", { name: r.name, sha256: loaded.sha256, via: "read_skill" });
    const alias = r.via === "alias" ? `["${asked}" is an alias: loaded skill ${r.name}]\n` : "";
    return `${alias}${loaded.text}\n\n[skill ${r.name} sha256 ${loaded.sha256}]`;
  }

  /**
   * The block for skills the owner @mentioned in `message`, within the 32 KiB budget. An unknown
   * @name is plain text; a skill over the remaining budget is refused whole, never cut.
   */
  function mentionBlock(message, { actor = "kernel" } = {}) {
    const loaded = [];
    const notLoaded = [];
    const blocks = [];
    let used = 0;
    for (const name of findSkillMentions(message)) {
      const s = skills.get(name);
      if (!s) {
        const refusal = refused.find((r) => r.name === name);
        if (refusal) { notLoaded.push({ name, reason: refusal.reason }); blocks.push(`### @${name}: NOT LOADED (refused: ${refusal.reason}). Tell the owner it was not loaded.`); }
        continue;
      }
      if (!s.userInvocable) continue;
      const fresh = readFresh(name);
      if (fresh.error) { notLoaded.push({ name, reason: fresh.error }); blocks.push(`### @${name}: NOT LOADED (${fresh.error}). Tell the owner it was not loaded.`); continue; }
      if (used + fresh.bytes > MAX_SKILL_CONTEXT_BYTES) {
        const reason = `${fresh.bytes} bytes would exceed the ${MAX_SKILL_CONTEXT_BYTES / 1024} KiB skill budget`;
        notLoaded.push({ name, reason });
        blocks.push(`### @${name}: NOT LOADED (${reason}). Tell the owner it was not loaded.`);
        continue;
      }
      used += fresh.bytes;
      loaded.push({ name, sha256: fresh.sha256, bytes: fresh.bytes });
      if (record) append("agent.skill.load", /^[A-Za-z0-9_.:-]{1,80}$/.test(actor) ? actor : "kernel", { name, sha256: fresh.sha256, via: "mention" });
      blocks.push(`### @${name} (sha256 ${fresh.sha256.slice(0, 16)})`, fresh.text.trim(), "");
    }
    return { text: blocks.join("\n").trim(), loaded, notLoaded, bytes: used };
  }

  return { skillsDir, list, get: (name) => skills.get(name) ?? null, refused, catalogueText, resolve, read, mentionBlock };
}

/** The read_skill tool definition (for defineOSTool); `getSkills` returns the active catalogue. */
export function readSkillToolDefinition(getSkills, t) {
  return {
    name: "read_skill",
    effect: "read",
    description: "Load one skill (a SKILL.md with step-by-step instructions for a kind of task) in full. Call it before a task a listed skill covers. Accepts common aliases and suggests the closest names for unknown ones.",
    inputSchema: t.object({ name: t.string({ min: 1, max: 200 }) }),
    execute: async ({ name }, ctx) => {
      const skills = getSkills();
      if (!skills) return "No skills are loaded on this system.";
      return skills.read(name, { actor: ctx?.actor });
    },
  };
}
