// Path rules for file arguments.
//
// Inside the agent's workspace: reads and writes run (subject to the mode).
// Outside it: reads ask, writes ask, and a delete is a floor. Credential and
// system-secret locations, and the system's own home folder (its keys, its
// database, its record), are refused outright, read or write: no approval is
// needed to read a private key, because nothing should.
//
// Paths are compared the way the most forgiving file system would read them:
// case-insensitively (Windows and macOS), with trailing dots and spaces on a
// name removed (Windows ignores them), and with NTFS alternate data streams
// (`file::$DATA`, `file:stream`) refused, since they name the same file under
// a different spelling.

import path from "node:path";

const SECRET_PATTERNS = [
  /(^|\/)\.ssh(\/|$)/, /(^|\/)\.gnupg(\/|$)/, /(^|\/)\.aws(\/|$)/, /(^|\/)\.azure(\/|$)/, /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.docker\/config\.json$/, /(^|\/)\.netrc$/, /(^|\/)\.npmrc$/, /(^|\/)\.pypirc$/, /(^|\/)\.git-credentials$/,
  /(^|\/)\.config\/gh(\/|$)/, /(^|\/)\.secrets?(\/|$)/, /(^|\/)\.env(\.[^/]*)?$/,
  /(^|\/)id_(rsa|ecdsa|ed25519|dsa)(\.pub)?$/, /\.(pem|key|p12|pfx|keystore|jks|kdbx|ppk|asc|gpg)$/,
  /^\/etc\/(shadow|gshadow|sudoers|ssh)/, /^\/proc\//, /^\/sys\//, /^\/var\/run\/docker\.sock$/, /^\/run\/docker\.sock$/,
  /(^|\/)identity\.json$/, /(^|\/)operator\.key$/, /(^|\/)handoff\.key$/, /(^|\/)owner\.key$/,
  /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/, /\/\.runtime(\/|$)/,
];

// Windows and macOS disks ignore case by default; Linux disks do not, so there
// /WORK and /work are different folders and must not compare equal
const FOLD_CASE = process.platform === "win32" || process.platform === "darwin";

/**
 * The comparable form of a path: forward slashes, trailing dots and spaces
 * removed from every name, lower case where the disk ignores case. Returns
 * null when the path names an alternate data stream or is otherwise not a
 * plain path.
 *
 * `shortNames: false` also refuses 8.3 short names (PROGRA~1), a second
 * spelling of a name. That is for what a caller writes. The system's own
 * folders (workspace, home, temp) may legitimately contain one, such as
 * C:\Users\RUNNER~1, so resolved paths built on them do not use it.
 */
export function canonicalPath(p, { shortNames = true } = {}) {
  let s = String(p).replace(/\\/g, "/");
  if (s.includes("\0")) return null;
  // a drive letter is the only colon a plain path may hold
  const drive = /^[a-zA-Z]:/.test(s) ? s.slice(0, 2) : "";
  if (s.slice(drive.length).includes(":")) return null;
  // network (UNC) paths, and \\?\ and \\.\ device paths, are not plain paths
  if (s.startsWith("//")) return null;
  if (!shortNames && /(^|\/)[^/]{1,8}~\d+(\.[^/]{0,3})?(\/|$)/.test(s)) return null;
  s = s.split("/").map((seg) => (seg === "." || seg === ".." ? seg : seg.replace(/[. ]+$/, ""))).join("/");
  return FOLD_CASE ? s.toLowerCase() : s;
}

/** True if `target` resolves inside `root`, comparing canonical forms. */
export function inside(root, target) {
  if (!root) return false;
  const r = canonicalPath(path.resolve(root));
  const t = canonicalPath(path.resolve(root, String(target)));
  if (r === null || t === null) return false;
  const base = r.endsWith("/") ? r : `${r}/`;
  return t === r || t.startsWith(base);
}

/**
 * Classify a path argument.
 *
 * Tools that open files must still resolve symlinks and junctions and re-check
 * the real path with `inside()` and `classifyPath()` before reading or writing,
 * because a link inside the workspace can point outside it.
 *
 * @param {string} p
 * @param {string|null} workspace  the agent's workspace (relative paths resolve here)
 * @param {{ write?: boolean, remove?: boolean, home?: string }} o
 * @returns {{ decision: "allow"|"ask"|"refuse", reason: string, floor?: string }}
 */
export function classifyPath(p, workspace, { write = false, remove = false, home = null } = {}) {
  const resolvedRaw = path.resolve(workspace || process.cwd(), String(p));
  const written = canonicalPath(p);
  const resolved = canonicalPath(resolvedRaw);
  // Short names (PROGRA~1) are refused in what the caller adds, not in the
  // workspace folder's own spelling (C:\Users\RUNNER~1\...): inside the
  // workspace only the part beyond it is judged, elsewhere the whole path.
  const ownPart = workspace && inside(workspace, resolvedRaw) ? path.relative(path.resolve(workspace), resolvedRaw) : String(p);
  const shortName = canonicalPath(ownPart, { shortNames: false }) === null;
  if (written === null || resolved === null || shortName) return { decision: "refuse", reason: `${p} is not a plain file path (a network or device path, a stream name, a short 8.3 name or a null byte)` };
  // secret names are matched without regard to case on every system
  const [w, r] = [written.toLowerCase(), resolved.toLowerCase()];
  if (SECRET_PATTERNS.some((re) => re.test(w) || re.test(r)))
    return { decision: "refuse", reason: `${p} is a credential or system-secret location` };
  // a workspace that contains the home folder would open the keys and the record to agents
  const workspaceUsable = Boolean(workspace) && !(home && inside(workspace, home));
  // the workspace before the home: the default workspace is a folder inside the home
  if (workspaceUsable && inside(workspace, resolvedRaw)) return { decision: "allow", reason: "inside the workspace" };
  if (home && inside(home, resolvedRaw)) return { decision: "refuse", reason: `${p} is inside the system's own home folder (its keys, database and record)` };
  if (remove) return { decision: "ask", floor: "delete", reason: `deletes ${p}, outside the workspace` };
  if (write) return { decision: "ask", reason: `writes ${p}, outside the workspace` };
  return { decision: "ask", reason: `reads ${p}, outside the workspace` };
}
