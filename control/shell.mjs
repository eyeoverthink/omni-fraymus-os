// Shell command classification for the approval gate.
//
// Fail closed: a command runs without asking only when every part of it is
// understood and known to be read-only. Anything the tokenizer cannot follow
// (substitution, subshells, here-documents, more than one line, unbalanced
// quotes) asks. The point is not to recognise every dangerous command, which
// cannot be done; it is to recognise the safe ones and ask about the rest.
//
// The "hardline" refusals (deleting the root, system or home directories,
// formatting a disk, writing to a raw block device, a fork bomb, killing every
// process, shutting the machine down) follow the list in Hermes Agent's
// approval/detection/patterns.py (MIT, Copyright (c) 2025 Nous Research). They
// are refused even with the owner's approval: no approval makes them safe.

const OPERATORS = new Set([";", "&&", "||", "|", "&"]);

// Programs that only read. Some take an argument that would make them write
// (sed -i, sort -o, find -delete); those are checked by JUDGES below.
const READ_ONLY = new Set([
  "cat", "head", "tail", "wc", "ls", "pwd", "echo", "printf", "date", "whoami", "id", "uname",
  "grep", "egrep", "fgrep", "rg", "find", "sort", "uniq", "cut", "tr", "nl", "tac",
  "diff", "cmp", "file", "stat", "du", "df", "basename", "dirname", "realpath", "readlink",
  "sha256sum", "sha1sum", "md5sum", "b2sum", "base64", "xxd", "od", "hexdump", "strings",
  "jq", "yq", "column", "fold", "fmt", "paste", "join", "comm", "expand", "unexpand", "rev",
  "true", "false", "test", "[", "seq", "env", "printenv", "which", "type", "tree",
  "ffprobe", "identify",
]);
// sed and awk are not here: their scripts can write files (w, print >) and run
// commands (e, system(), print | cmd) in more ways than a check can follow.

// Wrappers whose inner command is what runs.
const WRAPPERS = new Set(["timeout", "nice", "nohup", "time", "stdbuf", "env", "command", "exec", "builtin", "busybox", "ionice", "chrt", "taskset", "setsid", "unbuffer", "doas", "sudo"]);

// Argument judges: return a reason string when the call writes, runs another
// program, or reaches out. A judge sees every argument, so combined short
// flags (sort -ro FILE, sort -oFILE) are caught too.
const operands = (args) => args.filter((a) => !a.startsWith("-"));
const shortFlags = (args) => args.filter((a) => /^-[^-]/.test(a)).join("");
// GNU tools accept any unambiguous abbreviation of a long option (--out for
// --output, --comp for --compile), so a long option is matched as a possible
// prefix of each dangerous one, not by its exact spelling.
const longOpt = (args, names) => args.some((a) => {
  if (!a.startsWith("--") || a.length < 4) return false;
  const given = a.slice(2).split("=")[0].toLowerCase();
  return names.some((n) => n.startsWith(given));
});
const JUDGES = {
  sort: (args) => longOpt(args, ["output", "compress-program", "files0-from", "temporary-directory"]) || /[oT]/.test(shortFlags(args).replace(/-/g, ""))
    ? "sort can write a file or run a program" : null,
  uniq: (args) => operands(args).length > 1 ? "uniq writes its second file argument" : null,
  xxd: (args) => operands(args).length > 1 || args.some((a) => a === "-r" || /^-[a-z]*r/.test(a)) ? "xxd writes a file" : null,
  find: (args) => args.find((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a))
    ? "find with an action that writes or runs commands" : null,
  file: (args) => longOpt(args, ["compile"]) || /C/.test(shortFlags(args)) ? "file -C writes a compiled magic file" : null,
  rg: (args) => longOpt(args, ["pre", "pre-glob", "search-zip"]) || /z/.test(shortFlags(args)) ? "rg runs other programs on files (--pre, -z)" : null,
  yq: (args) => longOpt(args, ["inplace"]) || /i/.test(shortFlags(args)) ? "yq -i edits files in place" : null,
  // -o writes the listing; -R with -H writes an HTML file in every folder
  tree: (args) => longOpt(args, ["output"]) || /[oRH]/.test(shortFlags(args)) ? "tree can write files (-o, -R -H)" : null,
  date: (args) => longOpt(args, ["set"]) || /s/.test(shortFlags(args)) ? "date -s sets the clock" : null,
  // -report writes a log file in the working directory; -o writes output
  ffprobe: (args) => args.some((a) => /^-(report|o|dump_attachment)$/.test(a)) ? "ffprobe can write files (-report, -o)" : null,
  identify: (args) => args.some((a) => /^-(write|debug|log)/.test(a)) ? "identify can write files" : null,
};

// ---- tokenizer -------------------------------------------------------------

/**
 * Split a command line into words and operators, honouring single and double
 * quotes and backslash escapes. Returns { tokens, complex } where `complex` is
 * a reason string if the line uses anything this classifier does not follow.
 */
export function tokenize(line) {
  if (typeof line !== "string") return { tokens: [], complex: "not a string" };
  if (/[\r\n]/.test(line.trim())) return { tokens: [], complex: "more than one line" };
  const tokens = [];
  let word = "";
  let inWord = false;
  let i = 0;
  const push = () => { if (inWord) { tokens.push({ type: "word", value: word }); word = ""; inWord = false; } };
  while (i < line.length) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return { tokens: [], complex: "unbalanced quote" };
      word += line.slice(i + 1, end); inWord = true; i = end + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let chunk = "";
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "\\" && j + 1 < line.length) { chunk += line[j + 1]; j += 2; continue; }
        if (line[j] === "$" || line[j] === "`") return { tokens: [], complex: "expansion inside double quotes" };
        chunk += line[j]; j++;
      }
      if (j >= line.length) return { tokens: [], complex: "unbalanced quote" };
      word += chunk; inWord = true; i = j + 1; continue;
    }
    if (c === "\\") {
      if (i + 1 >= line.length) return { tokens: [], complex: "trailing backslash" };
      word += line[i + 1]; inWord = true; i += 2; continue;
    }
    if (c === "$" || c === "`") return { tokens: [], complex: "variable or command substitution" };
    if (c === "(" || c === ")" || c === "{" || c === "}") return { tokens: [], complex: "subshell or group" };
    if (c === "<") {
      if (line[i + 1] === "<") return { tokens: [], complex: "here-document" };
      if (line[i + 1] === "(") return { tokens: [], complex: "process substitution" };
      push(); tokens.push({ type: "redirect", value: "<" }); i += 1; continue;
    }
    if (c === ">") {
      push();
      const op = line[i + 1] === ">" ? ">>" : ">";
      tokens.push({ type: "redirect", value: op }); i += op.length; continue;
    }
    if (/\s/.test(c)) { push(); i++; continue; }
    const two = line.slice(i, i + 2);
    if (two === "&&" || two === "||") { push(); tokens.push({ type: "op", value: two }); i += 2; continue; }
    if (c === ";" || c === "|" || c === "&") {
      if (c === "&" && /^\d$/.test(word) === false && line[i + 1] === ">") return { tokens: [], complex: "redirect form" };
      push(); tokens.push({ type: "op", value: c }); i += 1; continue;
    }
    if (c === "*" || c === "?" || c === "[") { word += c; inWord = true; i++; continue; }
    word += c; inWord = true; i++;
  }
  push();
  return { tokens, complex: null };
}

/** Split tokens into simple commands: [{ words, redirects }]. */
export function simpleCommands(tokens) {
  const out = [];
  let current = { words: [], redirects: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "op") {
      if (current.words.length || current.redirects.length) out.push(current);
      current = { words: [], redirects: [] };
      continue;
    }
    if (t.type === "redirect") {
      const target = tokens[i + 1];
      current.redirects.push({ op: t.value, target: target?.type === "word" ? target.value : null });
      if (target?.type === "word") i++;
      continue;
    }
    current.words.push(t.value);
  }
  if (current.words.length || current.redirects.length) out.push(current);
  return out;
}

// ---- hardline floor --------------------------------------------------------

const SYSTEM_DIRS = ["/", "/home", "/root", "/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/opt", "/srv", "/sys", "/proc", "/dev", "/mnt", "/media", "/snap", "/run"];
const BLOCK_DEVICE = /^\/dev\/(sd|nvme|hd|mmcblk|vd|xvd|dm-|md|loop|disk|mapper\/|zram|sr|nbd)/;
const GLOB = /[*?[]/;

function normalisePath(p) {
  let s = p.replace(/\/+/g, "/");
  const parts = [];
  for (const seg of s.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { parts.pop(); continue; }
    parts.push(seg);
  }
  return (s.startsWith("/") ? "/" : "") + parts.join("/");
}

// What a recursive delete would reach, if it reaches somewhere that must never
// be deleted. `cwdIsSystem` is true when an earlier `cd` in the same line went
// to a system directory, so a relative target there is as bad as an absolute one.
// Does a relative path climb above the directory it starts in?
function climbsAbove(rel) {
  let depth = 0;
  for (const seg of rel.replace(/\/+/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    depth += seg === ".." ? -1 : 1;
    if (depth < 0) return true;
  }
  return false;
}

// What a recursive delete would reach, if it reaches somewhere that must never
// be deleted. `cwdIsSystem` is true when an earlier `cd` in the same line went
// to a system directory or home, so a relative target there is as bad as an
// absolute one.
function isDangerousDeleteTarget(arg, cwdIsSystem = false) {
  if (arg === "~" || arg === "~/" || arg === "~/*" || arg.startsWith("$HOME") || (arg.startsWith("~/") && normalisePath(arg.slice(2)) === "")) return "the home directory";
  // ~user is that user's home directory
  if (/^~[A-Za-z_][\w.-]*\/?\**$/.test(arg)) return "a user's home directory";
  if (/^[a-zA-Z]:([\\/].*)?$/.test(arg) && (normalisePath(("/" + arg.slice(2)).replace(/\\/g, "/").replace(/\*$/, "")) || "/") === "/") return "a drive root";
  if (!arg.startsWith("/")) {
    if (cwdIsSystem) return "a system directory (after cd)";
    if (climbsAbove(arg)) return "a path above the working directory";
    return null;
  }
  // a glob reaches everything under the folder before it: if that folder is the
  // root or a system directory, the delete reaches all of it (/*/, /home/*/)
  const parts = arg.split("/").filter(Boolean);
  const globAt = parts.findIndex((seg) => GLOB.test(seg));
  if (globAt >= 0) {
    const parent = normalisePath("/" + parts.slice(0, globAt).join("/")) || "/";
    if (parent === "/" || SYSTEM_DIRS.includes(parent)) return parent === "/" ? "a glob over the root filesystem" : `everything in the system directory ${parent}`;
  }
  const bare = arg.replace(/\/+$/, "").replace(/\/\*$/, "").replace(/\*$/, "").replace(/\/+$/, "") || "/";
  const n = normalisePath(bare) || "/";
  if (n === "/") return "the root filesystem";
  if (SYSTEM_DIRS.includes(n)) return `the system directory ${n}`;
  return null;
}

const DESTROY_DEVICE = new Set(["mkfs", "mke2fs", "mkswap", "mkfs.ext2", "mkfs.ext3", "mkfs.ext4", "mkfs.xfs", "mkfs.btrfs", "mkfs.vfat", "mkntfs", "wipefs", "blkdiscard", "fdisk", "sfdisk", "parted", "cfdisk", "sgdisk", "gdisk"]);

/** Refusals that hold even with approval. Returns a reason or null. */
export function hardline(cmd, state = {}) {
  // what actually runs: past leading VAR=value assignments and wrappers (env, timeout, busybox ...)
  let words = cmd.words.slice();
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
  words = unwrap(words);
  const [prog, ...args] = words;
  if (!prog) return null;
  const name = prog.replace(/\.exe$/i, "").split("/").pop();
  // xargs runs its command with paths read from input: the paths cannot be checked
  let deleter = null;
  // xargs and parallel run their command with arguments from input: unknowable here
  if (name === "xargs" || name === "parallel") {
    let rest = args.slice();
    while (rest.length && rest[0].startsWith("-")) rest = rest.slice(/^-(I|L|n|P|d|E|s|a|j)$/.test(rest[0]) ? 2 : 1);
    const inner = unwrap(rest);
    if (inner[0]?.split("/").pop() === "rm" && inner.slice(1).some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive")) return "a recursive delete of paths read from input";
  } else if (name === "rm") deleter = args;
  // a raw disk named anywhere in a command (cp /dev/zero /dev/sda, tee /dev/sda, cat /dev/sda)
  if (args.some((a) => BLOCK_DEVICE.test(a.replace(/^[a-z]+=/, "")))) return "a raw block device";
  if ((name === "pkill" || name === "killall") && args.some((a) => /^(\.|\.\*|\*|-1)$/.test(a))) return "killing every process";
  if (deleter && deleter.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive")) {
    for (const a of deleter) { if (a.startsWith("-")) continue; const what = isDangerousDeleteTarget(a, state.cwdIsSystem); if (what) return `recursive delete of ${what}`; }
  }
  if (name === "find" && args.includes("-delete")) {
    const start = args.find((a) => !a.startsWith("-"));
    const what = start ? isDangerousDeleteTarget(start, state.cwdIsSystem) : (state.cwdIsSystem ? "a system directory (after cd)" : null);
    if (what) return `find -delete under ${what}`;
  }
  if (DESTROY_DEVICE.has(name) || /^mkfs(\.[a-z0-9]+)?$/.test(name)) return "formatting or repartitioning a disk";
  if ((name === "dd" && args.some((a) => /^of=/.test(a) && BLOCK_DEVICE.test(a.slice(3)))) || (name === "shred" && args.some((a) => BLOCK_DEVICE.test(a))))
    return "writing over a raw block device";
  if (name === "kill" && args.some((a) => a === "-1")) return "killing every process";
  if (["shutdown", "reboot", "halt", "poweroff"].includes(name)) return "shutting the system down";
  if ((name === "init" || name === "telinit") && args.some((a) => a === "0" || a === "6")) return "shutting the system down";
  if (name === "systemctl" && args.some((a) => ["poweroff", "reboot", "halt", "kexec"].includes(a))) return "shutting the system down";
  for (const r of cmd.redirects) {
    if (r.target && (BLOCK_DEVICE.test(r.target) || r.target === "/proc/sysrq-trigger")) return "writing to a raw block device or the kernel's control file";
  }
  return null;
}

const FORK_BOMB = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;

// ---- floors (always ask, whatever the mode) ---------------------------------

const PUSH_PROGRAMS = {
  git: (args) => args.includes("push") ? "git push" : null,
  gh: (args) => (args[0] === "pr" && ["create", "merge"].includes(args[1])) || args[0] === "release" || (args[0] === "repo" && ["create", "delete"].includes(args[1])) ? `gh ${args.slice(0, 2).join(" ")}` : null,
  npm: (args) => args.includes("publish") ? "npm publish" : null,
  pnpm: (args) => args.includes("publish") ? "pnpm publish" : null,
  yarn: (args) => args.includes("publish") ? "yarn publish" : null,
  cargo: (args) => args.includes("publish") ? "cargo publish" : null,
  twine: (args) => args.includes("upload") ? "twine upload" : null,
  vercel: (args) => args.includes("--prod") || args.includes("deploy") ? "vercel deploy" : null,
  netlify: (args) => args.includes("deploy") ? "netlify deploy" : null,
  docker: (args) => args.includes("push") ? "docker push" : null,
  kubectl: (args) => ["apply", "delete", "rollout", "scale"].some((v) => args.includes(v)) ? `kubectl ${args[0]}` : null,
  terraform: (args) => ["apply", "destroy"].some((v) => args.includes(v)) ? `terraform ${args[0]}` : null,
};

const PAYMENT_HOSTS = /\b(api\.stripe\.com|api\.paypal\.com|api-m\.paypal\.com|checkout\.|\.braintreegateway\.com|api\.squareup\.com|coinbase\.com|api\.wise\.com)\b/i;

/** Floor classes: always ask, never covered by a grant. Returns { floor, reason } or null. */
export function floor(cmd) {
  let words = cmd.words.slice();
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
  words = unwrap(words);
  if (words[0] === "sudo" || words[0] === "doas") words = unwrap(words.slice(1));
  const [prog, ...args] = words;
  if (!prog) return null;
  const name = prog.split("/").pop();
  const push = PUSH_PROGRAMS[name]?.(args);
  if (push) return { floor: "publish", reason: `${push} publishes outside this machine` };
  if (["curl", "wget", "http", "httpie"].includes(name) && args.some((a) => PAYMENT_HOSTS.test(a))) return { floor: "spend", reason: "a call to a payment service" };
  return null;
}

// ---- classification --------------------------------------------------------

const WRAPPER_VALUE_OPTIONS = {
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-p", "--prompt", "-h", "--host", "-r", "--role", "-t", "--type", "-D", "--chdir", "-T", "--command-timeout"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]),
  taskset: new Set(["-c", "--cpu-list"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  chrt: new Set([]),
};

function unwrap(words) {
  let w = words.slice();
  for (let guard = 0; guard < 8 && w.length; guard++) {
    const name = w[0].split("/").pop().replace(/\.exe$/i, "");
    if (!WRAPPERS.has(name)) break;
    w = w.slice(1);
    // drop the wrapper's own options and arguments (timeout DURATION, env VAR=x, nice -n N, sudo -u USER)
    // the options of each wrapper that take a separate value
    const valued = WRAPPER_VALUE_OPTIONS[name] ?? new Set();
    while (w.length && (w[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || (name === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(w[0])))) {
      w = w.slice(valued.has(w[0]) && w.length > 1 ? 2 : 1);
    }
    // timeout's duration is its first operand
    if (name === "timeout" && w.length && /^\d+(\.\d+)?[smhd]?$/.test(w[0])) w = w.slice(1);
  }
  return w;
}

/**
 * Classify one shell command line.
 *
 * Returns { decision: "allow" | "ask" | "refuse", reason, floor? , commands }:
 *  - refuse: a hardline rule matched; no approval may run it.
 *  - ask: anything not proven read-only, or a floor class (which also sets `floor`).
 *  - allow: every simple command is a known read-only program with safe arguments,
 *    and no output is redirected to a file.
 */
export function classifyShell(line) {
  if (FORK_BOMB.test(String(line))) return { decision: "refuse", reason: "fork bomb" };
  const { tokens, complex } = tokenize(line);
  if (complex) return { decision: "ask", reason: `not followed by the classifier: ${complex}` };
  const commands = simpleCommands(tokens);
  if (!commands.length) return { decision: "ask", reason: "empty command" };
  const state = { cwdIsSystem: false };
  for (const cmd of commands) {
    const h = hardline(cmd, state);
    if (h) return { decision: "refuse", reason: h };
    const first = unwrap(cmd.words)[0];
    if (first === "cd" || first === "pushd") {
      const to = unwrap(cmd.words)[1] ?? "~";
      state.cwdIsSystem = to === "~" || to === "-" || Boolean(isDangerousDeleteTarget(to.endsWith("/") ? to : to, false));
    }
  }
  for (const cmd of commands) {
    const f = floor(cmd);
    if (f) return { decision: "ask", floor: f.floor, reason: f.reason };
  }
  const reasons = [];
  for (const cmd of commands) {
    if (cmd.redirects.some((r) => r.op === ">" || r.op === ">>")) { reasons.push("output is written to a file"); continue; }
    const words = unwrap(cmd.words);
    if (!words.length) { reasons.push("a wrapper with no command"); continue; }
    const name = words[0].split("/").pop();
    if (words[0].includes("/") && !words[0].startsWith("/usr/bin/") && !words[0].startsWith("/bin/")) { reasons.push(`runs a program by path (${words[0]})`); continue; }
    if (!READ_ONLY.has(name)) { reasons.push(`${name} is not a known read-only program`); continue; }
    const judged = JUDGES[name]?.(words.slice(1));
    if (judged) reasons.push(judged);
  }
  if (reasons.length) return { decision: "ask", reason: reasons.join("; ") };
  return { decision: "allow", reason: "read-only commands" };
}
