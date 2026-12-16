// Adapted from Fraymus Ultimate admin/tests/unit/sandbox_env.spec.ts, run_shell.spec.ts and python_sandbox.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDockerArgs,
  checkNetwork,
  checkWorkspacePath,
  runSandbox,
  runPython,
  runShell,
  dockerAvailable,
  imagePresent,
  sha256,
  SandboxError,
  DEFAULT_IMAGE,
} from '../../tools/sandbox.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const TMP = join(here, `.tmp-sandbox-${process.pid}`)
before(() => mkdirSync(TMP, { recursive: true }))
after(() => rmSync(TMP, { recursive: true, force: true }))

const noRealpath = () => {
  throw new Error('ENOENT')
}

// ---------------------------------------------------------------------------------------------------------------
// buildDockerArgs: every option
// ---------------------------------------------------------------------------------------------------------------

test('default python args: no network, read-only, caps dropped, nobody, limits, tmpfs /tmp and /work, never pulls', () => {
  assert.deepEqual(buildDockerArgs({ language: 'python', name: 'n1' }), [
    'run', '--rm', '-i', '--pull', 'never',
    '--name', 'n1',
    '--label', 'omni.sandbox=python-sandbox',
    '--network', 'none',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--user', '65534:65534',
    '--memory', `${256 * 1024 * 1024}b`,
    '--memory-swap', `${256 * 1024 * 1024}b`,
    '--cpus', '1',
    '--pids-limit', '64',
    '--ulimit', `fsize=${32 * 1024 * 1024}:${32 * 1024 * 1024}`,
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m,mode=1777',
    '--tmpfs', '/work:rw,nosuid,nodev,size=64m,mode=1777',
    '--workdir', '/work',
    '--env', 'HOME=/work', '--env', 'PYTHONDONTWRITEBYTECODE=1', '--env', 'MPLCONFIGDIR=/work',
    '--entrypoint', 'python3',
    DEFAULT_IMAGE,
    '-I', '-u', '-',
  ])
})

test('default shell args: noexec /tmp, a minimal PATH, code read from stdin by /bin/sh', () => {
  const a = buildDockerArgs({ language: 'shell', name: 'n2', image: 'alpine:3.22' })
  assert.ok(a.includes('omni.sandbox=run-shell'))
  assert.equal(a[a.indexOf('--tmpfs') + 1], '/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777')
  assert.ok(a.includes('PATH=/usr/local/bin:/usr/bin:/bin'))
  assert.ok(a.includes('TMPDIR=/tmp'))
  assert.deepEqual(a.slice(-4), ['/bin/sh', 'alpine:3.22', '-c', 'script=$(cat); exec /bin/sh -c "$script" sandbox'])
  assert.equal(a[a.length - 5], '--entrypoint')
})

test('limits: memory (swap equal), cpus, pids and file size reach the args', () => {
  const a = buildDockerArgs({ language: 'python', name: 'n', memoryMb: 1024, cpus: 2.5, pids: 256, fsizeMb: 100 })
  const val = (flag) => a[a.indexOf(flag) + 1]
  assert.equal(val('--memory'), `${1024 * 1024 * 1024}b`)
  assert.equal(val('--memory-swap'), `${1024 * 1024 * 1024}b`)
  assert.equal(val('--cpus'), '2.5')
  assert.equal(val('--pids-limit'), '256')
  assert.equal(val('--ulimit'), `fsize=${100 * 1024 * 1024}:${100 * 1024 * 1024}`)
  assert.ok(a.includes('--read-only') && a.includes('ALL'), 'the rest of the lockdown is untouched')
})

test('limits: out-of-range, non-numeric and fractional pids are refused, not silently replaced', () => {
  for (const bad of [{ memoryMb: 8 }, { memoryMb: 99999 }, { memoryMb: '512' }, { cpus: 0 }, { cpus: 64 }, { pids: 8 }, { pids: 64.5 }, { fsizeMb: 0 }, { fsizeMb: NaN }])
    assert.throws(() => buildDockerArgs({ language: 'python', name: 'n', ...bad }), SandboxError, JSON.stringify(bad))
})

test('network: none by default; host and container:* always refused; others only from the caller allowlist', () => {
  assert.equal(checkNetwork(), 'none')
  assert.equal(checkNetwork('none', []), 'none')
  for (const n of ['host', 'container:omni_admin', 'container:abc'])
    assert.throws(() => checkNetwork(n, [n, 'host']), /never allowed/, n)
  assert.throws(() => checkNetwork('bridge', []), /not on the allowed list/)
  assert.throws(() => checkNetwork('omni_tools', ['other']), /not on the allowed list/)
  assert.equal(checkNetwork('omni_tools', ['omni_tools']), 'omni_tools')
  assert.equal(checkNetwork('bridge', ['bridge']), 'bridge')
  assert.throws(() => checkNetwork('-x', ['-x']), /not valid/)
  assert.throws(() => checkNetwork('a b', ['a b']), /not valid/)
  const a = buildDockerArgs({ language: 'shell', name: 'n', network: 'omni_tools', allowedNetworks: ['omni_tools'] })
  assert.equal(a[a.indexOf('--network') + 1], 'omni_tools')
  assert.throws(() => buildDockerArgs({ language: 'shell', name: 'n', network: 'host', allowedNetworks: ['host'] }), /never allowed/)
})

test('image, name and language are validated', () => {
  assert.throws(() => buildDockerArgs({ language: 'ruby', name: 'n' }), /language/)
  assert.throws(() => buildDockerArgs({ language: 'python', name: 'n', image: '--privileged' }), /image/)
  assert.throws(() => buildDockerArgs({ language: 'python', name: 'n', image: 'a b' }), /image/)
  assert.throws(() => buildDockerArgs({ language: 'python', name: '-rm' }), /name/)
  assert.equal(buildDockerArgs({ language: 'python', name: 'n', image: 'ghcr.io/x/y:1.2@sha256:abc' }).at(-4), 'ghcr.io/x/y:1.2@sha256:abc')
})

test('workspace: a checked host folder is bind-mounted at /work (rw or ro) in place of the /work tmpfs', () => {
  const rw = buildDockerArgs({ language: 'shell', name: 'n', workspace: { hostPath: '/home/vaughn/omni-workspace/' }, realpath: noRealpath })
  assert.equal(rw[rw.indexOf('--mount') + 1], 'type=bind,source=/home/vaughn/omni-workspace,target=/work')
  assert.ok(!rw.includes('/work:rw,nosuid,nodev,size=64m,mode=1777'))
  assert.ok(rw.includes('/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777'), '/tmp stays a tmpfs')
  const path = rw.filter((x) => x.startsWith('PATH='))
  assert.equal(path.length, 1, 'exactly one PATH')
  assert.match(path[0], /^PATH=\/work\/tools\/bin:/)
  assert.ok(rw.includes('TMPDIR=/work/.tmp'))
  assert.ok(!rw.some((e) => /^(?:[A-Z_]*(TOKEN|SECRET|PASSWORD)[A-Z_]*)=/.test(e)), 'no secret in the env')
  const ro = buildDockerArgs({ language: 'python', name: 'n', workspace: { hostPath: 'F:\\Claude-Work\\ws', mode: 'ro' }, realpath: noRealpath })
  assert.equal(ro[ro.indexOf('--mount') + 1], 'type=bind,source=F:\\Claude-Work\\ws,target=/work,readonly')
  assert.ok(!ro.includes('TMPDIR=/work/.tmp'), 'no TMPDIR in a read-only workspace')
  assert.throws(() => buildDockerArgs({ language: 'python', name: 'n', workspace: { hostPath: '/srv/w', mode: 'x' }, realpath: noRealpath }), /mode/)
})

test('workspace blocklist (POSIX): Fraymus refusals plus system and credential folders', () => {
  assert.equal(checkWorkspacePath('/srv/w', { realpath: noRealpath }), '/srv/w')
  for (const bad of [
    'relative/dir', '/', '/etc', '/etc/x', '/var/run/docker.sock', '/run/docker.sock', '/a/../etc', '/a:b', '/proc/1',
    '/sys', '/dev/sda', '/boot', '/var/lib/docker/volumes', '/usr/lib', '/root', '/home/u/.ssh', '/home/u/.aws/creds',
    '/home/u/.config/gcloud', '//server/share', '/a,b', '/a"b', '/srv/./w',
  ])
    assert.throws(() => checkWorkspacePath(bad, { realpath: noRealpath }), SandboxError, bad)
  assert.throws(() => checkWorkspacePath('/srv/data', { realpath: noRealpath, extraBlocked: ['/srv/data'] }), SandboxError)
})

test('workspace blocklist (Windows): drive roots, system folders, UNC and pipes are refused', () => {
  assert.equal(checkWorkspacePath('D:/work/proj/', { realpath: noRealpath }), 'D:\\work\\proj')
  for (const bad of [
    'C:\\', 'C:/', 'c:\\Windows', 'C:\\windows\\system32', 'C:\\Program Files\\x', 'C:\\Program Files (x86)', 'C:\\ProgramData',
    '\\\\server\\share', '\\\\.\\pipe\\docker_engine', 'C:\\Users\\u\\.ssh', 'C:\\Users\\u\\..\\..\\Windows', 'C:relative',
  ])
    assert.throws(() => checkWorkspacePath(bad, { realpath: noRealpath }), SandboxError, bad)
})

test('workspace: a symlink or junction that leads into a blocked folder is refused by its real path', () => {
  const target = process.platform === 'win32' ? join(TMP, 'fake.ssh-target', '.ssh') : join(TMP, 'fake-etc', '.ssh')
  mkdirSync(target, { recursive: true })
  const link = join(TMP, 'innocent')
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => checkWorkspacePath(link), /credentials folder/)
  const plain = join(TMP, 'plain')
  mkdirSync(plain)
  assert.ok(checkWorkspacePath(plain))
})

// ---------------------------------------------------------------------------------------------------------------
// runSandbox against a fake docker CLI: validation, timeout -> kill + rm, output caps, hashes
// ---------------------------------------------------------------------------------------------------------------

function fakeDocker() {
  const script = join(TMP, 'fake-docker.mjs')
  const log = join(TMP, `docker-${Math.random().toString(16).slice(2)}.log`)
  writeFileSync(log, '')
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs'
const [, , log, ...argv] = process.argv
const cmd = argv[0]
if (cmd === 'version') { process.stdout.write('29.0.0\\n'); process.exit(0) }
if (cmd === 'kill' || cmd === 'rm') { appendFileSync(log, cmd + ' ' + argv.at(-1) + '\\n'); process.exit(0) }
if (cmd !== 'run') process.exit(1)
const name = argv[argv.indexOf('--name') + 1]
appendFileSync(log, 'run ' + name + ' ' + JSON.stringify(argv) + '\\n')
let code = ''
process.stdin.on('data', (d) => (code += d))
process.stdin.on('end', () => {
  if (code === 'SLEEP') {
    const t = setInterval(() => { if (readFileSync(log, 'utf8').includes('kill ' + name)) { clearInterval(t); process.exit(137) } }, 20)
    setTimeout(() => process.exit(99), 20000)
    return
  }
  let m
  if ((m = /^BIG (\\d+)$/.exec(code))) {
    const chunk = Buffer.alloc(65536, 'a')
    let left = Number(m[1])
    const pump = () => { while (left > 0) { const n = Math.min(left, chunk.length); left -= n; if (!process.stdout.write(chunk.subarray(0, n))) return process.stdout.once('drain', pump) } process.exit(0) }
    return pump()
  }
  if ((m = /^EXIT (\\d+)$/.exec(code))) { process.stdout.write('out:' + code); process.stderr.write('err'); process.stdout.end(() => process.exit(Number(m[1]))); return }
  if (code === 'DOCKERERR') { process.stderr.write('docker: Error response from daemon: No such image: python:3-slim\\n'); process.exit(125) }
  process.stdout.write(code)
  process.exit(0)
})
`
  )
  return { dockerCommand: [process.execPath, script, log], log: () => readFileSync(log, 'utf8') }
}

test('empty or oversized code and bad timeouts are refused before docker is started', async () => {
  const d = fakeDocker()
  await assert.rejects(runPython('   ', d), /non-empty code/)
  await assert.rejects(runShell('', d), /non-empty command/)
  await assert.rejects(runPython('x'.repeat(20_001), d), /longer than 20000/)
  await assert.rejects(runShell('x'.repeat(8001), d), /longer than 8000/)
  await assert.rejects(runShell('ls', { ...d, timeoutMs: 10 }), /timeoutMs/)
  await assert.rejects(runShell('ls', { ...d, network: 'host', allowedNetworks: ['host'] }), /never allowed/)
  assert.equal(d.log(), '', 'docker never ran')
})

test('a run returns exit code, output, hashes and duration; the code reaches the container on stdin', async () => {
  const d = fakeDocker()
  const r = await runShell('EXIT 3', d)
  assert.equal(r.exitCode, 3)
  assert.equal(r.stdout, 'out:EXIT 3')
  assert.equal(r.stderr, 'err')
  assert.equal(r.timedOut, false)
  assert.equal(r.truncated, false)
  assert.equal(r.error, null)
  assert.equal(r.commandSha256, sha256('EXIT 3'))
  assert.equal(r.stdoutSha256, sha256('out:EXIT 3'))
  assert.equal(r.stderrSha256, sha256('err'))
  assert.ok(r.durationMs >= 0)
  const ok = await runPython('print("hi")\n# ünïcode', d)
  assert.equal(ok.exitCode, 0)
  assert.equal(ok.stdout, 'print("hi")\n# ünïcode')
  assert.doesNotMatch(d.log(), /print\(/, 'code is not on the docker command line')
  assert.doesNotMatch(d.log(), /\nkill |\nrm /, 'a normal run needs no kill or rm (--rm removes it)')
})

test('timeout: the container is killed by name and removed, and the result says timed out', async () => {
  const d = fakeDocker()
  const t0 = Date.now()
  const r = await runShell('SLEEP', { ...d, timeoutMs: 1000 })
  assert.equal(r.timedOut, true)
  assert.equal(r.exitCode, null)
  assert.ok(Date.now() - t0 < 10_000)
  const name = /run (omni-sbx-[0-9a-f]{16}) /.exec(d.log())[1]
  assert.match(d.log(), new RegExp(`kill ${name}`))
  assert.match(d.log(), new RegExp(`rm ${name}`))
})

test('an abort signal stops the run like a timeout', async () => {
  const d = fakeDocker()
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 200)
  const r = await runShell('SLEEP', { ...d, signal: ac.signal })
  assert.equal(r.timedOut, true)
  assert.match(d.log(), /kill omni-sbx-/)
})

test('output is capped (python 4000 / shell 8000 characters) and the hash covers the whole stream', async () => {
  const d = fakeDocker()
  const r = await runShell('BIG 100000', d)
  assert.equal(r.stdout.length, 8000)
  assert.equal(r.truncated, true)
  assert.equal(r.stdoutSha256, sha256(Buffer.alloc(100000, 'a')))
  const p = await runPython('BIG 5000', d)
  assert.equal(p.stdout.length, 4000)
  const custom = await runShell('BIG 50', { ...d, maxStdout: 10 })
  assert.equal(custom.stdout, 'a'.repeat(10))
  assert.equal(custom.truncated, true)
})

test('output past the hard limit kills the run', async () => {
  const d = fakeDocker()
  const r = await runShell(`BIG ${17 * 1024 * 1024}`, d)
  assert.equal(r.truncated, true)
  assert.match(r.error, /killed/)
  assert.match(d.log(), /rm omni-sbx-/)
})

test('docker itself failing (exit 125, missing CLI) is reported as an error, not as program output', async () => {
  const d = fakeDocker()
  const r = await runShell('DOCKERERR', d)
  assert.equal(r.exitCode, 125)
  assert.match(r.error, /docker refused/)
  const missing = await runShell('ls', { dockerCommand: [join(TMP, 'no-such-docker-binary')] })
  assert.equal(missing.exitCode, null)
  assert.match(missing.error, /not found|could not be started/)
})

// ---------------------------------------------------------------------------------------------------------------
// Real Docker (skipped with a reason when Docker or a local image is missing; never pulls)
// ---------------------------------------------------------------------------------------------------------------

const hasDocker = await dockerAvailable()
async function firstPresent(candidates) {
  if (!hasDocker) return null
  for (const c of candidates) if (await imagePresent(c)) return c
  return null
}
const pyImage = await firstPresent([process.env.OMNI_TEST_PYTHON_IMAGE, 'python:3-slim', 'python:3.12-slim', 'node:22-bookworm'].filter(Boolean))
const shImage = await firstPresent([process.env.OMNI_TEST_SHELL_IMAGE, 'alpine:3.22', 'alpine', 'busybox', pyImage].filter(Boolean))
const noDocker = !hasDocker ? 'Docker is not available (docker version failed)' : false
const pySkip = noDocker || (!pyImage && 'no local image with python3 (python:3-slim or node:22-bookworm); tests never pull')
const shSkip = noDocker || (!shImage && 'no local image with /bin/sh; tests never pull')

test('docker: python runs, prints, fails with a traceback and an exit code', { skip: pySkip }, async () => {
  const ok = await runPython('import sys\nprint(sum(range(10)))\nprint("warn", file=sys.stderr)', { image: pyImage, timeoutMs: 60_000 })
  assert.equal(ok.error, null, ok.stderr)
  assert.equal(ok.exitCode, 0, ok.stderr)
  assert.equal(ok.stdout.trim(), '45')
  assert.equal(ok.stderr.trim(), 'warn')
  const bad = await runPython('raise ValueError("boom")', { image: pyImage, timeoutMs: 60_000 })
  assert.equal(bad.exitCode, 1)
  assert.match(bad.stderr, /ValueError: boom/)
})

test('docker: the container has no network, a read-only root, uid 65534 and no capabilities', { skip: shSkip }, async () => {
  const r = await runShell(
    'id -u; id -g; ls /sys/class/net; touch /rootfile 2>/dev/null && echo ROOT-WRITABLE || echo root-ro; echo ok > /work/f && cat /work/f; grep CapEff /proc/self/status',
    { image: shImage, timeoutMs: 60_000 }
  )
  assert.equal(r.error, null, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines[0], '65534')
  assert.equal(lines[1], '65534')
  assert.equal(lines[2], 'lo', 'only the loopback interface')
  assert.equal(lines[3], 'root-ro')
  assert.equal(lines[4], 'ok')
  assert.match(lines[5], /CapEff:\s+0+$/)
})

test('docker: the timeout kills the container and it is removed', { skip: shSkip }, async () => {
  // only this test's container matters: other sandbox runs on the machine may be going on
  const list = () => new Set(execFileSync('docker', ['ps', '-a', '--filter', 'label=omni.sandbox', '--format', '{{.Names}}'], { encoding: 'utf8', windowsHide: true }).split(/\s+/).filter(Boolean))
  const before = list()
  const t0 = Date.now()
  const r = await runShell('sleep 60', { image: shImage, timeoutMs: 3000 })
  assert.equal(r.timedOut, true)
  assert.ok(Date.now() - t0 < 30_000)
  const leftover = [...list()].filter((n) => !before.has(n))
  assert.deepEqual(leftover, [], 'no sandbox container left behind')
})

test('docker: output is capped and the file-size limit holds', { skip: shSkip }, async () => {
  const r = await runShell('i=0; while [ $i -lt 3000 ]; do echo 0123456789; i=$((i+1)); done; head -c 3000000 /dev/zero > /work/big 2>/dev/null; echo rc=$? >&2', {
    image: shImage,
    timeoutMs: 60_000,
    fsizeMb: 1,
  })
  assert.equal(r.stdout.length, 8000)
  assert.equal(r.truncated, true)
  assert.doesNotMatch(r.stderr, /rc=0/, 'writing a 3 MB file under a 1 MB fsize limit fails')
})

test('docker: a missing image is refused, never pulled', { skip: noDocker }, async () => {
  const r = await runShell('true', { image: 'omni-no-such-image:never', timeoutMs: 30_000 })
  assert.equal(r.exitCode, 125)
  assert.match(r.error, /docker refused/)
  assert.equal(await imagePresent('omni-no-such-image:never'), false, 'nothing was pulled')
})
