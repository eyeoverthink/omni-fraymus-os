// Adapted from Fraymus Ultimate admin/app/utils/agent_tools/sandbox_env.ts, run_shell.ts and python_sandbox.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
/**
 * run_python / run_shell: run code in a fresh, locked-down Docker container through the `docker` CLI.
 *
 * Every call starts a new container from an image already on this machine (`--pull never`: never downloaded here)
 * with no network unless the caller allows a named one, a read-only root, every capability dropped,
 * no-new-privileges, uid/gid 65534 (nobody), memory / CPU / process / file-size limits, a small tmpfs at /tmp and a
 * scratch tmpfs at /work (or a checked host folder mounted there). The container is started with `--rm`; at the
 * timeout it is killed explicitly and removed. Output returned is capped; the hashes cover everything the process
 * wrote (up to the hard output limit, past which the run is killed).
 *
 * The docker CLI is started with child_process.execFile (never a shell). The code goes to the container on stdin,
 * not on the command line. This module never decides approvals.
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'

export const DEFAULT_IMAGE = 'python:3-slim'
export const SANDBOX_LABEL = 'omni.sandbox'
export const HARD_OUTPUT_LIMIT = 16 * 1024 * 1024
export const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
export const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/

/** Per-language defaults (Fraymus' values). */
export const LANGUAGES = Object.freeze({
  python: Object.freeze({ timeoutMs: 20_000, maxCodeChars: 20_000, maxStdout: 4000, maxStderr: 2000, label: 'python-sandbox' }),
  shell: Object.freeze({ timeoutMs: 30_000, maxCodeChars: 8000, maxStdout: 8000, maxStderr: 3000, label: 'run-shell' }),
})

/** Resource limits: defaults and the accepted range of each. */
export const DEFAULT_LIMITS = Object.freeze({ memoryMb: 256, cpus: 1, pids: 64, fsizeMb: 32 })
export const LIMIT_RANGES = Object.freeze({
  memoryMb: [32, 16_384],
  cpus: [0.1, 16],
  pids: [16, 4096],
  fsizeMb: [1, 16_384],
  timeoutMs: [1000, 600_000],
})

export class SandboxError extends Error {}

/** Host paths a workspace may never be, or be inside (POSIX hosts). */
export const BLOCKED_POSIX_PREFIXES = Object.freeze([
  '/etc', '/proc', '/sys', '/dev', '/boot', '/run', '/var/run', '/var/lib/docker', // Fraymus' list
  '/var/lib/containerd', '/bin', '/sbin', '/lib', '/lib64', '/usr', '/root', // added here
])
/** Host paths a workspace may never be, or be inside (Windows hosts, compared case-insensitively, any drive). */
export const BLOCKED_WINDOWS_PREFIXES = Object.freeze([
  '\\windows', '\\program files', '\\program files (x86)', '\\programdata', '\\$recycle.bin', '\\system volume information',
])
/** Folder names that hold credentials; a workspace may not be or contain-a-path-through one of them. */
export const SECRET_DIR_NAMES = Object.freeze(['.ssh', '.aws', '.docker', '.gnupg', '.kube', '.azure', '.config/gcloud'])

/**
 * Check a host folder for the /work mount. Returns the cleaned path; throws SandboxError on an unsafe value.
 * Accepts POSIX absolute paths and Windows drive paths. When the path exists, its real path (symlinks and
 * junctions followed) must pass too.
 */
export function checkWorkspacePath(hostPath, { extraBlocked = [], realpath = (p) => realpathSync.native(p) } = {}) {
  const raw = String(hostPath ?? '').trim()
  const check = (p) => {
    if (!p) throw new SandboxError('workspace path is empty')
    if (/[,"\n\r\0]/.test(p)) throw new SandboxError('workspace path may not contain commas, quotes or control characters')
    const win = /^[A-Za-z]:[\\/]/.test(p)
    if (!win && !p.startsWith('/')) throw new SandboxError('workspace must be an absolute host path')
    if (p.startsWith('//') || p.startsWith('\\\\')) throw new SandboxError('network and device paths are not allowed')
    const segments = p.split(/[\\/]+/)
    if (segments.includes('..') || segments.includes('.')) throw new SandboxError('workspace path may not contain "." or ".." segments')
    const lowerSegs = segments.map((s) => s.toLowerCase())
    for (const name of SECRET_DIR_NAMES) {
      const parts = name.split('/')
      for (let i = 0; i + parts.length <= lowerSegs.length; i++)
        if (parts.every((x, j) => lowerSegs[i + j] === x)) throw new SandboxError(`workspace may not be in a credentials folder (${name})`)
    }
    if (/docker\.sock$|docker_engine/i.test(p)) throw new SandboxError('workspace may not be the Docker socket')
    if (win) {
      const clean = p.replace(/\//g, '\\').replace(/\\+$/, '')
      const rest = clean.slice(2).toLowerCase() // after "C:"
      if (!rest) throw new SandboxError(`workspace may not be the drive root ${clean}\\`)
      const blockedList = [...BLOCKED_WINDOWS_PREFIXES, ...extraBlocked.filter((b) => /^[A-Za-z]:|^\\/.test(b)).map((b) => b.replace(/^[A-Za-z]:/, '').replace(/\//g, '\\').toLowerCase())]
      for (const b of blockedList) if (rest === b || rest.startsWith(b + '\\')) throw new SandboxError(`workspace may not be ${clean}`)
      return clean
    }
    if (p.includes(':')) throw new SandboxError('workspace path may not contain ":"')
    const clean = p.replace(/\/+$/, '') || '/'
    if (clean === '/') throw new SandboxError('workspace may not be /')
    for (const b of [...BLOCKED_POSIX_PREFIXES, ...extraBlocked.filter((x) => x.startsWith('/'))])
      if (clean === b || clean.startsWith(b + '/')) throw new SandboxError(`workspace may not be ${clean}`)
    return clean
  }
  const clean = check(raw)
  let real = null
  try {
    real = realpath(clean)
  } catch {
    real = null // does not exist (docker will refuse the mount) or cannot be read
  }
  if (real && real !== clean) check(String(real).replace(/^\\\\\?\\/, ''))
  return clean
}

/** The network to use: "none" unless the caller allows a named one. "host" and "container:*" are always refused. */
export function checkNetwork(network = 'none', allowedNetworks = []) {
  const n = String(network ?? 'none').trim() || 'none'
  if (n === 'none') return 'none'
  if (n === 'host' || n.startsWith('container:')) throw new SandboxError(`network "${n}" is never allowed`)
  if (!NETWORK_NAME_RE.test(n)) throw new SandboxError(`network name "${n}" is not valid`)
  if (!Array.isArray(allowedNetworks) || !allowedNetworks.includes(n))
    throw new SandboxError(`network "${n}" is not on the allowed list`)
  return n
}

function limit(name, value) {
  const v = value ?? DEFAULT_LIMITS[name]
  const [lo, hi] = LIMIT_RANGES[name]
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new SandboxError(`${name} must be a number from ${lo} to ${hi}`)
  return v
}

/** Environment for a mounted workspace (Fraymus' layout for tools installed into /work/tools). */
export function workspaceEnv(writable) {
  return {
    PATH: '/work/tools/bin:/work/tools/npm-global/bin:/usr/local/bin:/usr/bin:/bin:/work/tools/venv/bin',
    PYTHONPATH: '/work/tools/pylibs',
    NPM_CONFIG_PREFIX: '/work/tools/npm-global',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    XDG_CACHE_HOME: '/work/.cache',
    ...(writable ? { TMPDIR: '/work/.tmp' } : {}),
  }
}

const SHELL_ENTRY = 'script=$(cat); exec /bin/sh -c "$script" sandbox'

/**
 * Pure: the `docker` argument list for one sandbox run. Throws SandboxError on any unsafe or out-of-range option.
 *
 * @param {object} spec
 * @param {'python'|'shell'} spec.language
 * @param {string} spec.name container name
 * @param {string} [spec.image] default python:3-slim
 * @param {string} [spec.network] default "none"
 * @param {string[]} [spec.allowedNetworks] networks the caller permits besides "none"
 * @param {number} [spec.memoryMb] 32..16384, default 256 (swap set equal)
 * @param {number} [spec.cpus] 0.1..16, default 1
 * @param {number} [spec.pids] 16..4096, default 64
 * @param {number} [spec.fsizeMb] 1..16384, default 32 (largest file a process may write)
 * @param {{hostPath: string, mode?: 'rw'|'ro'}} [spec.workspace] host folder mounted at /work
 * @param {string[]} [spec.extraBlockedPaths]
 * @returns {string[]}
 */
export function buildDockerArgs(spec) {
  const lang = LANGUAGES[spec?.language]
  if (!lang) throw new SandboxError('language must be "python" or "shell"')
  const image = spec.image ?? DEFAULT_IMAGE
  if (typeof image !== 'string' || !IMAGE_RE.test(image)) throw new SandboxError('image name is not valid')
  if (typeof spec.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(spec.name)) throw new SandboxError('container name is not valid')
  const network = checkNetwork(spec.network, spec.allowedNetworks)
  const memoryMb = limit('memoryMb', spec.memoryMb)
  const cpus = limit('cpus', spec.cpus)
  const pids = limit('pids', spec.pids)
  if (!Number.isInteger(pids)) throw new SandboxError('pids must be a whole number')
  const fsizeMb = limit('fsizeMb', spec.fsizeMb)
  const fsize = Math.round(fsizeMb * 1024 * 1024)
  const memBytes = Math.round(memoryMb * 1024 * 1024)

  let workMount
  let workEnv = {}
  if (spec.workspace) {
    const mode = spec.workspace.mode ?? 'rw'
    if (mode !== 'rw' && mode !== 'ro') throw new SandboxError('workspace mode must be rw or ro')
    const src = checkWorkspacePath(spec.workspace.hostPath, { extraBlocked: spec.extraBlockedPaths ?? [], realpath: spec.realpath })
    workMount = ['--mount', `type=bind,source=${src},target=/work${mode === 'ro' ? ',readonly' : ''}`]
    workEnv = workspaceEnv(mode === 'rw')
  } else {
    workMount = ['--tmpfs', '/work:rw,nosuid,nodev,size=64m,mode=1777']
  }

  const baseEnv =
    spec.language === 'python'
      ? { HOME: '/work', PYTHONDONTWRITEBYTECODE: '1', MPLCONFIGDIR: '/work' }
      : { HOME: '/work', TMPDIR: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' }
  const env = { ...baseEnv, ...workEnv }
  const tmp = spec.language === 'shell' ? '/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777' : '/tmp:rw,nosuid,nodev,size=16m,mode=1777'
  const cmd = spec.language === 'python' ? ['python3', '-I', '-u', '-'] : ['/bin/sh', '-c', SHELL_ENTRY]

  return [
    'run', '--rm', '-i', '--pull', 'never',
    '--name', spec.name,
    '--label', `${SANDBOX_LABEL}=${lang.label}`,
    '--network', network,
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--user', '65534:65534',
    '--memory', `${memBytes}b`,
    '--memory-swap', `${memBytes}b`,
    '--cpus', String(cpus),
    '--pids-limit', String(pids),
    '--ulimit', `fsize=${fsize}:${fsize}`,
    '--tmpfs', tmp,
    ...workMount,
    '--workdir', '/work',
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    '--entrypoint', cmd[0],
    image,
    ...cmd.slice(1),
  ]
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/** Keeps the first `maxChars` characters of a stream and hashes all of it. */
class Capture {
  constructor(maxChars) {
    this.maxChars = maxChars
    this.keepBytes = maxChars * 4 + 4
    this.head = []
    this.kept = 0
    this.total = 0
    this.hash = createHash('sha256')
  }
  push(chunk) {
    this.total += chunk.length
    this.hash.update(chunk)
    if (this.kept < this.keepBytes) {
      const part = chunk.subarray(0, this.keepBytes - this.kept)
      this.head.push(part)
      this.kept += part.length
    }
  }
  result() {
    const text = Buffer.concat(this.head, this.kept).toString('utf8')
    const truncated = this.kept < this.total || text.length > this.maxChars
    return { text: text.length > this.maxChars ? text.slice(0, this.maxChars) : text, truncated, sha256: this.hash.digest('hex') }
  }
}

/**
 * Run code in a fresh container.
 *
 * @param {object} opts buildDockerArgs' options (language, image, network, allowedNetworks, limits, workspace) plus:
 * @param {string} opts.code Python source or a shell command
 * @param {number} [opts.timeoutMs] 1000..600000 (python 20 s, shell 30 s)
 * @param {number} [opts.maxStdout] characters returned (python 4000, shell 8000)
 * @param {number} [opts.maxStderr] characters returned (python 2000, shell 3000)
 * @param {AbortSignal} [opts.signal] aborting counts as a timeout
 * @param {string[]} [opts.dockerCommand] the docker CLI as [file, ...prefixArgs] (default ['docker'])
 * @returns {Promise<{exitCode: number|null, stdout: string, stderr: string, truncated: boolean, timedOut: boolean,
 *   durationMs: number, commandSha256: string, stdoutSha256: string, stderrSha256: string, error: string|null}>}
 */
export async function runSandbox(opts) {
  const lang = LANGUAGES[opts?.language]
  if (!lang) throw new SandboxError('language must be "python" or "shell"')
  const code = String(opts.code ?? '')
  if (!code.trim()) throw new SandboxError(`${opts.language === 'python' ? 'run_python needs non-empty code' : 'run_shell needs a non-empty command'}`)
  if (code.length > lang.maxCodeChars) throw new SandboxError(`code longer than ${lang.maxCodeChars} characters`)
  const timeoutMs = opts.timeoutMs ?? lang.timeoutMs
  const [tlo, thi] = LIMIT_RANGES.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs < tlo || timeoutMs > thi) throw new SandboxError(`timeoutMs must be from ${tlo} to ${thi}`)
  const name = `omni-sbx-${randomBytes(8).toString('hex')}`
  const args = buildDockerArgs({ ...opts, name })
  const [dockerFile, ...prefix] = opts.dockerCommand ?? ['docker']
  const docker = (extra, cb) => nodeExecFile(dockerFile, [...prefix, ...extra], { windowsHide: true, timeout: 30_000 }, cb ?? (() => {}))
  const dockerP = (extra) => new Promise((resolve) => docker(extra, (err) => resolve(!err)))

  const out = new Capture(opts.maxStdout ?? lang.maxStdout)
  const err = new Capture(opts.maxStderr ?? lang.maxStderr)
  const started = Date.now()
  let timedOut = false
  let killedForOutput = false
  let error = null

  const exitCode = await new Promise((resolve) => {
    let finished = false
    const child = nodeExecFile(
      dockerFile,
      [...prefix, ...args],
      { encoding: 'buffer', maxBuffer: HARD_OUTPUT_LIMIT, windowsHide: true },
      (e) => {
        finished = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onStop)
        if (!e) return resolve(0)
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          killedForOutput = true
          error = `output passed ${HARD_OUTPUT_LIMIT} bytes; the run was killed`
          return resolve(null)
        }
        if (typeof e.code === 'string') {
          error = e.code === 'ENOENT' ? 'the docker CLI was not found' : `docker could not be started (${e.code})`
          return resolve(null)
        }
        if (timedOut) return resolve(null)
        resolve(typeof e.code === 'number' ? e.code : null)
      }
    )
    child.stdout?.on('data', (c) => out.push(c))
    child.stderr?.on('data', (c) => err.push(c))
    child.stdin?.on('error', () => {}) // the container may exit before reading everything
    child.stdin?.end(code)
    const onStop = () => {
      if (finished || timedOut) return
      timedOut = true
      docker(['kill', name], () => {
        if (!finished) child.kill()
      })
    }
    const timer = setTimeout(onStop, timeoutMs)
    if (opts.signal?.aborted) onStop()
    else opts.signal?.addEventListener('abort', onStop, { once: true })
  })

  if (timedOut || killedForOutput || error) {
    await dockerP(['kill', name])
    await dockerP(['rm', '-f', name])
  }
  const o = out.result()
  const e = err.result()
  if (exitCode === 125 && !error && /^docker: |Unable to find image|Error response from daemon/m.test(e.text))
    error = `docker refused to run the container: ${e.text.trim().split('\n')[0].slice(0, 300)}`
  return {
    exitCode: timedOut ? null : exitCode,
    stdout: o.text,
    stderr: e.text,
    truncated: o.truncated || e.truncated || killedForOutput,
    timedOut,
    durationMs: Date.now() - started,
    commandSha256: sha256(code),
    stdoutSha256: o.sha256,
    stderrSha256: e.sha256,
    error,
  }
}

/** run_python: Python source in a fresh container. */
export const runPython = (code, opts = {}) => runSandbox({ ...opts, language: 'python', code })
/** run_shell: a /bin/sh command in a fresh container. */
export const runShell = (command, opts = {}) => runSandbox({ ...opts, language: 'shell', code: command })

/** True when the docker CLI answers and a daemon is reachable. */
export function dockerAvailable(dockerCommand = ['docker']) {
  const [file, ...prefix] = dockerCommand
  return new Promise((resolve) =>
    nodeExecFile(file, [...prefix, 'version', '--format', '{{.Server.Version}}'], { windowsHide: true, timeout: 15_000 }, (e, stdout) =>
      resolve(!e && String(stdout).trim().length > 0)
    )
  )
}

/** True when `image` is present locally (this module never pulls). */
export function imagePresent(image, dockerCommand = ['docker']) {
  const [file, ...prefix] = dockerCommand
  return new Promise((resolve) =>
    nodeExecFile(file, [...prefix, 'image', 'inspect', '--format', '{{.Id}}', image], { windowsHide: true, timeout: 15_000 }, (e) => resolve(!e))
  )
}
