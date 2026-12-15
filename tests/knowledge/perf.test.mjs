import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openStore, estimateSize } from '../../knowledge/store.mjs'
import { makeTmpDir, rng, gaussian, randomVector, testFingerprint } from './helpers/fakes.mjs'

const tmp = makeTmpDir()
after(() => tmp.remove())

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

test('timing: search 20,000 chunks of 768 dimensions', { timeout: 300_000 }, (t) => {
  const dims = 768
  const total = 20_000
  const perDoc = 100
  const g = gaussian(rng(2026))
  const store = openStore({ path: join(tmp.dir, 'perf.db') })
  store.bindEmbedder(testFingerprint(dims, 'perf'))

  const t0 = performance.now()
  for (let d = 0; d < total / perDoc; d++) {
    const rows = []
    for (let i = 0; i < perDoc; i++) {
      rows.push({ text: `document ${d} chunk ${i} about topic ${(d * perDoc + i) % 97}`, vector: randomVector(dims, g), keywords: ['topic'] })
    }
    store.replaceDocument({ id: `doc-${d}`, title: `Doc ${d}`, contentHash: `h${d}` }, rows)
  }
  const insertMs = performance.now() - t0
  assert.equal(store.count(), total)

  const queries = Array.from({ length: 30 }, () => randomVector(dims, g))
  for (const q of queries.slice(0, 3)) store.search(q, { queryText: 'topic' }) // warm the JIT

  const full = []
  const scan = []
  for (const q of queries) {
    let s = performance.now()
    const res = store.search(q, { queryText: 'about topic', scoreThreshold: -1 })
    full.push(performance.now() - s)
    assert.equal(res.length, 5)
    s = performance.now()
    store.searchDense(q, { k: 15, rescore: false })
    scan.push(performance.now() - s)
  }
  const stats = store.stats()
  const est = estimateSize({ chunks: total, dims })
  const lines = [
    `insert ${total} chunks × ${dims} dims: ${(insertMs / 1000).toFixed(2)} s`,
    `search (int8 scan + float re-score of 30 + rerank + diversity), 30 queries: median ${median(full).toFixed(2)} ms, max ${Math.max(...full).toFixed(2)} ms`,
    `int8 scan alone: median ${median(scan).toFixed(2)} ms`,
    `in-memory index ${(stats.ramBytes / 1024 ** 2).toFixed(1)} MiB (estimate ${(est.ramBytes / 1024 ** 2).toFixed(1)} MiB); SQLite files ${(stats.diskBytes / 1024 ** 2).toFixed(1)} MiB`,
  ]
  for (const l of lines) {
    console.log(`# ${l}`)
    t.diagnostic(l)
  }
  assert.ok(median(full) < 1000, `median search ${median(full)} ms`)
  store.close()
})
