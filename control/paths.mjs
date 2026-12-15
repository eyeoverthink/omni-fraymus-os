// Path rules for file arguments.
//
// Inside the agent's workspace: reads and writes run. Outside it: reads of
// ordinary files ask, writes ask, and a delete is a floor. Credential and
// system-secret locations are refused outright, read or write: no approval is
// needed to read a private key, because nothing should.

import path from "node:path";

const SECRET_PATTERNS = [
  /(^|\/)\.ssh(\/|$)/, /(^|\/)\.gnupg(\/|$)/, /(^|\/)\.aws(\/|$)/, /(^|\/)\.azure(\/|$)/, /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.docker\/config\.json$/, /(^|\/)\.netrc$/, /(^|\/)\.npmrc$/, /(^|\/)\.pypirc$/, /(^|\/)\.git-credentials$/,
  /(^|\/)\.config\/gh(\/|$)/, /(^|\/)\.secrets(\/|$)/, /(^|\/)\.env(\.[^/]*)?$/,
  /(^|\/)id_(rsa|ecdsa|ed25519|dsa)(\.pub)?$/, /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^\/etc\/(shadow|gshadow|sudoers)/, /^\/proc\//, /^\/sys\//, /^\/var\/run\/docker\.sock$/, /^\/run\/docker\.sock$/,
  /(^|\/)identity\.json$/, /(^|\/)operator\.key$/, /(^|\/)handoff\.key$/,
];

function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

/** True if `target` resolves inside `root` (both resolved, no symlink check: see note). */
export function inside(root, target) {
  if (!root) return false;
  const r = path.resolve(root);
  const t = path.resolve(r, target);
  const rel = path.relative(r, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Classify a path argument.
 * Note: this judges the path as written, resolved against the workspace. Tools
 * that open files must still resolve symlinks and re-check with `inside()`
 * on the real path before writing (tools/ do this), because a link inside the
 * workspace can point outside it.
 *
 * @returns {{ decision: "allow"|"ask"|"refuse", reason: string, floor?: string }}
 */
export function classifyPath(p, workspace, { write = false, remove = false } = {}) {
  const posix = toPosix(p);
  const resolved = toPosix(path.resolve(workspace || process.cwd(), p));
  if (SECRET_PATTERNS.some((re) => re.test(posix) || re.test(resolved)))
    return { decision: "refuse", reason: `${p} is a credential or system-secret location` };
  if (workspace && inside(workspace, p)) return { decision: "allow", reason: "inside the workspace" };
  if (remove) return { decision: "ask", floor: "delete", reason: `deletes ${p}, outside the workspace` };
  if (write) return { decision: "ask", reason: `writes ${p}, outside the workspace` };
  return { decision: "ask", reason: `reads ${p}, outside the workspace` };
}
