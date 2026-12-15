// Test helpers for the knowledge module: a deterministic fake embedding server (Ollama and OpenAI-compatible routes on
// 127.0.0.1, port 0), a fake clock, a seeded random source and scratch folders under tests/knowledge/.tmp-*.

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const TESTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

/** A scratch folder under tests/knowledge/.tmp-*, and its removal. */
export function makeTmpDir() {
  const dir = mkdtempSync(join(TESTS_DIR, '.tmp-'))
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/** mulberry32 — a small seeded PRNG. */
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Standard normal samples from a PRNG (Box–Muller). */
export function gaussian(rand) {
  return () => {
    let u = 0
    while (u === 0) u = rand()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand())
  }
}

export function randomVector(dims, g) {
  const v = new Float32Array(dims)
  for (let i = 0; i < dims; i++) v[i] = g()
  return v
}

const seedOf = (s) => createHash('sha256').update(s).digest().readUInt32LE(0)

const PREFIXES = ['search_document: ', 'search_query: ']

/** The fake model: a sum of per-word pseudo-random vectors (bag of words), normalised. Deterministic per seed. */
export function fakeVector(text, { dims = 64, seed = 'A', noise = 0 } = {}) {
  let t = String(text)
  for (const p of PREFIXES) if (t.startsWith(p)) t = t.slice(p.length)
  const words = t.toLowerCase().match(/[a-z0-9]+/g) ?? ['<empty>']
  const v = new Float64Array(dims)
  for (const w of words) {
    const g = gaussian(rng(seedOf(`${seed}|${w}`)))
    for (let i = 0; i < dims; i++) v[i] += g()
  }
  if (noise) {
    const g = gaussian(rng(seedOf(`noise|${t}`)))
    for (let i = 0; i < dims; i++) v[i] += noise * g()
  }
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  return Array.from(v, (x) => x / n)
}

/**
 * Start the fake embedding server.
 * Options (changeable later with `set`): dims, seed, noise, delayMs (real time), dropNext (destroy the next n
 * sockets without answering), failStatus (answer this HTTP status), contextLimitChars (reject longer inputs like
 * Ollama does), shuffle (return /v1 rows out of order).
 */
export async function startFakeEmbedServer(options = {}) {
  const cfg = { dims: 64, seed: 'A', noise: 0, delayMs: 0, dropNext: 0, failStatus: null, contextLimitChars: null, shuffle: false, ...options }
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      let json = null
      try {
        json = JSON.parse(body || '{}')
      } catch {
        json = null
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: json })
      if (cfg.dropNext > 0) {
        cfg.dropNext -= 1
        req.socket.destroy()
        return
      }
      if (cfg.delayMs) await new Promise((r) => setTimeout(r, cfg.delayMs))
      if (res.destroyed) return
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (cfg.failStatus) return send(cfg.failStatus, { error: 'fake failure' })
      if (req.method !== 'POST' || !json) return send(400, { error: 'bad request' })
      const inputs = Array.isArray(json.input) ? json.input : [json.input]
      if (cfg.contextLimitChars && inputs.some((s) => String(s).length > cfg.contextLimitChars)) {
        return send(400, { error: 'the input length exceeds the context length' })
      }
      const vectors = inputs.map((s) => fakeVector(s, cfg))
      if (req.url === '/api/embed') return send(200, { model: json.model, embeddings: vectors })
      if (req.url === '/v1/embeddings') {
        let data = vectors.map((embedding, index) => ({ object: 'embedding', index, embedding }))
        if (cfg.shuffle) data = data.reverse()
        return send(200, { object: 'list', model: json.model, data })
      }
      return send(404, { error: 'not found' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    cfg,
    set: (o) => Object.assign(cfg, o),
    vector: (text) => fakeVector(text, cfg),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** A manual clock: timers fire only when time is advanced (`run` advances to each next timer while waiting). */
export function createFakeClock(start = 1_000_000) {
  let now = start
  let seq = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: now + Math.max(0, ms || 0), fn, id })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    sleep: (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms)),
    pending: () => timers.size,
    /** Move time forward, firing due timers in order. */
    advance(ms) {
      const target = now + ms
      for (;;) {
        const next = [...timers.values()].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!next) break
        timers.delete(next.id)
        now = next.at
        next.fn()
      }
      now = target
    },
    /** Await `promise`, jumping to the next timer whenever nothing else can happen. */
    async run(promise) {
      let settled = false
      promise.then(
        () => (settled = true),
        () => (settled = true)
      )
      for (let guard = 0; guard < 10_000; guard++) {
        for (let i = 0; i < 5 && !settled; i++) await new Promise((r) => setImmediate(r))
        if (settled) return promise
        const next = [...timers.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!next) throw new Error('fake clock: promise is stuck with no timers pending')
        timers.delete(next.id)
        now = Math.max(now, next.at)
        next.fn()
      }
      throw new Error('fake clock: too many steps')
    },
  }
  return clock
}

/** A fingerprint for tests that do not go through a server. */
export function testFingerprint(dims, tag = 'test') {
  const vector = Array.from({ length: dims }, (_, i) => Math.sin(i + 1 + tag.length))
  return { model: tag, dims, hash: createHash('sha256').update(`${tag}|${dims}`).digest('hex'), vector }
}
