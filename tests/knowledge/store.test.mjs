import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  openStore,
  quantize,
  dequantize,
  normalize,
  rerankResults,
  applySourceDiversity,
  applyRelevanceFloor,
  estimateSize,
  storageVerdict,
  EmbedderNotBoundError,
  EmbedderMismatchError,
} from '../../knowledge/store.mjs'
import { cosine } from '../../knowledge/fingerprint.mjs'
import { makeTmpDir, rng, gaussian, randomVector, testFingerprint } from './helpers/fakes.mjs'

let tmp
before(() => {
  tmp = makeTmpDir()
})
after(() => tmp.remove())

const chunk = (text, vector, extra = {}) => ({ text, vector, keywords: [], ...extra })

test('int8 quantise/dequantise: error within scale/2 below the clip bound, cosine above 0.995', () => {
  const g = gaussian(rng(7))
  let sum = 0
  for (let n = 0; n < 200; n++) {
    const x = normalize(randomVector(768, g))
    const { q, scale, bound } = quantize(x)
    const d = dequantize(q, scale)
    let clipped = 0
    for (let i = 0; i < x.length; i++) {
      if (Math.abs(x[i]) <= bound) assert.ok(Math.abs(x[i] - d[i]) <= scale / 2 + 1e-7, `component ${i}`)
      else {
        clipped++
        assert.ok(Math.abs(d[i]) <= bound + 1e-7)
        assert.ok(Math.abs(Math.abs(x[i]) - Math.abs(d[i]) - (Math.abs(x[i]) - bound)) < scale / 2 + 1e-7)
      }
    }
    assert.ok(clipped <= Math.ceil(0.01 * 768), `at most 1 % clipped, got ${clipped}`)
    // 99th-percentile clipping costs a little on Gaussian vectors (about 7 of 768 components are clipped)
    assert.ok(cosine(x, d) > 0.995, `cosine ${cosine(x, d)}`)
    sum += cosine(x, d)
    // without clipping (quantile 1 = the largest |x|) only rounding remains
    const full = quantize(x, 1)
    assert.ok(cosine(x, dequantize(full.q, full.scale)) > 0.9999)
  }
  console.log(`# mean cosine(x, dequantised) over 200 Gaussian 768-d vectors at quantile 0.99: ${(sum / 200).toFixed(5)}`)
  // one outlier does not flatten the rest: the bound is the 99th percentile, not the maximum
  const v = new Float32Array(768).fill(0.01)
  v[0] = 50
  const { q, scale } = quantize(v)
  assert.equal(q[0], 127)
  assert.ok(Math.abs(q[1] * scale - 0.01) < 1e-9)
  // all zeros
  assert.equal(quantize(new Float32Array(8)).scale, 0)
})

function bulkStore(name, vectors, perDoc = 100) {
  const store = openStore({ path: join(tmp.dir, name) })
  store.bindEmbedder(testFingerprint(vectors[0].length))
  for (let d = 0; d * perDoc < vectors.length; d++) {
    const rows = vectors.slice(d * perDoc, (d + 1) * perDoc).map((v, i) => chunk(`doc ${d} chunk ${i}`, v))
    store.replaceDocument({ id: `doc-${d}`, contentHash: `h${d}` }, rows)
  }
  return store
}

test('search correctness: int8 scan + float re-score matches brute-force float top-k', () => {
  const dims = 768
  const g = gaussian(rng(11))
  const vectors = Array.from({ length: 3000 }, () => randomVector(dims, g))
  const store = bulkStore('topk.db', vectors)
  assert.equal(store.count(), 3000)
  const unit = vectors.map((v) => normalize(v))
  const k = 10
  let overlapRescored = 0
  let overlapInt8 = 0
  const queries = 25
  for (let qi = 0; qi < queries; qi++) {
    const q = randomVector(dims, g)
    const qn = normalize(q)
    const exact = unit
      .map((v, i) => {
        let s = 0
        for (let j = 0; j < dims; j++) s += v[j] * qn[j]
        return { i, s }
      })
      .sort((a, b) => b.s - a.s)
      .slice(0, k)
    const exactIds = new Set(exact.map((e) => e.i + 1)) // rowids are 1-based in insertion order
    const got = store.searchDense(q, { k })
    const int8only = store.searchDense(q, { k, rescore: false })
    overlapRescored += got.filter((r) => exactIds.has(r.id)).length / k
    overlapInt8 += int8only.filter((r) => exactIds.has(r.id)).length / k
    // the re-scored scores are the exact float cosines
    assert.ok(Math.abs(got[0].score - exact[0].s) < 1e-5 || !exactIds.has(got[0].id))
  }
  overlapRescored /= queries
  overlapInt8 /= queries
  console.log(`# top-${k} overlap with brute-force float search: re-scored ${overlapRescored.toFixed(3)}, int8 only ${overlapInt8.toFixed(3)}`)
  assert.ok(overlapRescored >= 0.95, `re-scored overlap ${overlapRescored}`)
  assert.ok(overlapRescored >= overlapInt8)
  store.close()
})

test('keyword rerank (pure): boosts only results above 0.35, heading boost, capped at 1', () => {
  const rows = [
    { text: 'General notes on many topics.', keywords: 'general notes', score: 0.71, title: 'Misc', section: '' },
    { text: 'How to purify water by boiling it.', keywords: 'purify water boiling', score: 0.7, title: 'Water', section: 'Boiling' },
    { text: 'purify water boiling', keywords: 'purify water boiling', score: 0.3, title: '', section: '' },
  ]
  const out = rerankResults(rows, ['purify', 'water', 'boiling'], 'purify water boiling')
  assert.equal(out[0].text, 'How to purify water by boiling it.')
  // 0.7 + direct √(3/3)·0.075·0.7 + heading √(2/3)·0.1·0.7 + keyword √1·0.1·0.7
  const expected = 0.7 + 0.075 * 0.7 + Math.sqrt(2 / 3) * 0.1 * 0.7 + 0.1 * 0.7
  assert.ok(Math.abs(out[0].finalScore - expected) < 1e-12)
  assert.equal(out.find((r) => r.score === 0.3).finalScore, 0.3, 'no boost under 0.35')
  assert.equal(out.find((r) => r.score === 0.71).finalScore, 0.71)
  const capped = rerankResults([{ text: 'water', keywords: 'water', score: 0.99, title: 'water' }], ['water'], 'water')
  assert.ok(capped[0].finalScore <= 1)
})

test('relevance floor and source diversity (pure)', () => {
  const rows = [
    { docId: 'A', finalScore: 0.9 },
    { docId: 'A', finalScore: 0.89 },
    { docId: 'A', finalScore: 0.88 },
    { docId: 'B', finalScore: 0.85 },
  ]
  const d = applySourceDiversity(rows)
  assert.deepEqual(
    d.map((r) => r.docId),
    ['A', 'B', 'A', 'A']
  )
  assert.ok(Math.abs(d[2].finalScore - 0.89 * 0.85) < 1e-12)
  assert.ok(Math.abs(d[3].finalScore - 0.88 * 0.85 * 0.85) < 1e-12)
  assert.deepEqual(applyRelevanceFloor(rows, 0.885), { survivors: rows.slice(0, 2), belowFloor: 2 })
  assert.equal(applyRelevanceFloor(rows, 0).survivors.length, 4)
})

test('store.search: keyword rerank lifts the matching chunk, threshold and stages, delete by document, reopen', () => {
  const path = join(tmp.dir, 'rerank.db')
  let store = openStore({ path })
  store.bindEmbedder(testFingerprint(4))
  // both chunks are nearly equally close to the query; only one mentions its words
  store.replaceDocument({ id: 'misc', title: 'Misc', contentHash: 'm' }, [
    chunk('Assorted notes on camping gear.', [1, 0.02, 0, 0], { keywords: ['assorted', 'notes', 'camping', 'gear'] }),
  ])
  store.replaceDocument({ id: 'water', title: 'Water', contentHash: 'w' }, [
    chunk('Boil water for a minute to purify it.', [1, 0, 0.03, 0], { section: 'Purify', keywords: ['boil', 'water', 'minute', 'purify'] }),
    chunk('Unrelated far away chunk.', [0, 0, 0, 1]),
  ])
  const q = [1, 0.025, 0, 0]
  const dense = store.search(q, { queryText: '' , minFinalScore: 0 })
  assert.equal(dense[0].docId, 'misc', 'without words the closer vector wins')
  const stages = {}
  const res = store.search(q, { queryText: 'how to purify water', stages })
  assert.equal(res[0].docId, 'water', 'keyword rerank moves the matching chunk up')
  assert.equal(res[0].section, 'Purify')
  assert.ok(res[0].score > res[0].semanticScore)
  assert.equal(res.length, 2, 'the orthogonal chunk is under the 0.3 threshold')
  assert.equal(stages.dense[0].docId, 'misc')
  assert.equal(stages.reranked[0].docId, 'water')

  assert.equal(store.deleteDocument('water'), 2)
  assert.equal(store.count(), 1)
  assert.ok(store.search(q, { queryText: 'purify water' }).every((r) => r.docId !== 'water'))
  assert.equal(store.getDocument('water'), null)
  store.close()

  store = openStore({ path })
  store.bindEmbedder(testFingerprint(4))
  assert.equal(store.count(), 1, 'the int8 index is rebuilt from SQLite on open')
  assert.equal(store.search(q)[0].docId, 'misc')
  store.close()
})

test('embedder guard on the store: unbound, mismatch, confirm, reset', () => {
  const path = join(tmp.dir, 'guard.db')
  const store = openStore({ path })
  assert.throws(() => store.search([1, 0, 0, 0]), EmbedderNotBoundError)
  const a = testFingerprint(4, 'model-a')
  assert.equal(store.bindEmbedder(a).status, 'new')
  store.replaceDocument({ id: 'd', contentHash: 'x' }, [chunk('t', [1, 0, 0, 0])])
  const b = { ...testFingerprint(4, 'model-b'), vector: [0, 1, 0, 0] }
  const cmp = store.bindEmbedder(b)
  assert.equal(cmp.status, 'different')
  assert.throws(() => store.search([1, 0, 0, 0]), EmbedderMismatchError)
  assert.throws(() => store.replaceDocument({ id: 'e', contentHash: 'y' }, [chunk('t', [1, 0, 0, 0])]), EmbedderMismatchError)
  assert.equal(store.bindEmbedder(a).status, 'same', 'the original embedder is still accepted')
  store.bindEmbedder(b)
  assert.equal(store.confirmEmbedder().status, 'same')
  assert.equal(store.search([1, 0, 0, 0]).length, 1)
  assert.equal(store.bindEmbedder(a).status, 'different', 'after confirming, b is the store embedder')
  store.resetForEmbedder()
  assert.equal(store.count(), 0)
  assert.equal(store.listDocuments().length, 0)
  assert.equal(store.embedderStatus().stored.hash, a.hash)
  const wide = testFingerprint(8, 'wide')
  assert.equal(store.bindEmbedder(wide).status, 'different')
  assert.throws(() => store.confirmEmbedder(), RangeError, 'a different dimension cannot be confirmed')
  store.resetForEmbedder()
  store.replaceDocument({ id: 'w', contentHash: 'z' }, [chunk('t', new Array(8).fill(1))])
  assert.equal(store.stats().dims, 8)
  store.close()
})

test('size estimate and storage verdict', () => {
  const e = estimateSize({ chunks: 20_000, dims: 768 })
  assert.equal(e.ramBytes, 20_000 * (768 + 60))
  assert.ok(e.float32RamBytes > 3.5 * e.ramBytes)
  assert.equal(storageVerdict({ chunks: 20_000, dims: 768, totalMemoryBytes: 16 * 1024 ** 3 }).level, 'ok')
  const big = storageVerdict({ chunks: 50_000_000, dims: 768, totalMemoryBytes: 16 * 1024 ** 3 })
  assert.equal(big.level, 'too_large')
  assert.match(big.message, /more than/)
})
