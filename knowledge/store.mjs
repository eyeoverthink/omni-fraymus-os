// Behaviour adapted from Fraymus Ultimate admin/app/utils/kb_memory.ts and admin/app/services/rag_service.ts (searchSimilarDocuments, rerankResults, applySourceDiversity) and admin/app/utils/misc.ts (applyRelevanceFloor) (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// A vector store in SQLite (node:sqlite), replacing Fraymus' Qdrant collection for an owner-sized knowledge base.
//
// Storage, following kb_memory.ts' "compact" mode (int8 in memory for the scan, full vectors on disk to re-score the
// few best hits):
// - documents(id, title, source, content_hash, …) and chunks(doc_id, idx, section, text, keywords, q, scale, f32).
// - Each vector is normalised, then quantised to int8 with its own scale. The scale comes from quantile clipping
//   (Qdrant's `quantile: 0.99`, which Fraymus' COMPACT_CREATE sets): the bound is the 99th percentile of |x|, values
//   beyond it are clipped, so one outlier does not waste the int8 range of the other 767 components.
// - The int8 rows are also kept in one contiguous Int8Array in memory (loaded at open, kept in step with writes).
//
// Search, as Fraymus' searchSimilarDocuments with COMPACT_SEARCH_PARAMS (rescore, oversampling 2):
// 1. exact cosine of the float query against every int8 row (no approximate index: a full scan of 20,000 × 768 is a
//    few tens of milliseconds, and exact means no recall loss from a graph);
// 2. the best limit × 3 × 2 rows are re-scored with their float32 vectors read from SQLite, and rows under the
//    score threshold (0.3) are dropped; the best limit × 3 go on;
// 3. Fraymus' keyword rerank (keyword overlap, direct term and heading boosts, only above a 0.35 semantic score);
// 4. the relevance floor (minFinalScore) on the reranked score;
// 5. the source diversity penalty (0.85^n for the n-th chunk of the same document), then the best `limit`.
//
// Why float32 on disk for the re-score and not dequantised int8: re-scoring with the dequantised vector gives back
// exactly the int8 score (the per-vector scale cancels in a cosine), so it could not correct any ordering error.
// Reading 30 float32 rows from SQLite costs well under a millisecond and fixes the order of the rows that matter;
// the cost is 4 bytes per dimension on disk, none in memory.
//
// Embedder guard: the store keeps the fingerprint of the embedder that built it (fingerprint.mjs). Inserts and
// searches are refused until an embedder is bound, and refused for a different embedder until the owner either
// confirms it (confirmEmbedder) or re-indexes (resetForEmbedder, then ingest again).

import { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import { totalmem } from 'node:os'
import { compare } from './fingerprint.mjs'
import { extractKeywords } from './text.mjs'

export const QUANTILE = 0.99
export const MIN_SEMANTIC_THRESHOLD = 0.35
export const DIVERSITY_PENALTY = 0.85
export const DEFAULT_SCORE_THRESHOLD = 0.3
export const DEFAULT_LIMIT = 5
export const CANDIDATE_MULTIPLIER = 3
export const OVERSAMPLING = 2
export const MEMORY_BUDGET_SHARE = 0.6

export class EmbedderNotBoundError extends Error {
  constructor() {
    super('no embedder is bound to this store; call bindEmbedder(fingerprint) first')
    this.name = 'EmbedderNotBoundError'
  }
}

export class EmbedderMismatchError extends Error {
  constructor(comparison) {
    super(
      `this store was built with a different embedder (${comparison.reason}); ` +
        'confirm the new embedder (confirmEmbedder) or re-index (resetForEmbedder and ingest again)'
    )
    this.name = 'EmbedderMismatchError'
    this.comparison = comparison
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Vectors

/** Unit-length float32 copy. Throws on a zero or non-finite vector (it has no direction to compare). */
export function normalize(vector) {
  const v = Float32Array.from(vector)
  let n = 0
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i])) throw new RangeError('vector has a non-finite component')
    n += v[i] * v[i]
  }
  if (!(n > 0)) throw new RangeError('vector is all zeros')
  const inv = 1 / Math.sqrt(n)
  for (let i = 0; i < v.length; i++) v[i] *= inv
  return v
}

/**
 * int8 with a per-vector scale and quantile clipping: bound = the `quantile` of |x| (the largest |x| if that is 0),
 * scale = bound / 127, q = round(clamp(x, -bound, bound) / scale).
 * Error bound: |x − q·scale| ≤ scale/2 for |x| ≤ bound; clipped components lose |x| − bound.
 */
export function quantize(vector, quantile = QUANTILE) {
  const n = vector.length
  const abs = new Float64Array(n)
  let max = 0
  for (let i = 0; i < n; i++) {
    abs[i] = Math.abs(vector[i])
    if (abs[i] > max) max = abs[i]
  }
  abs.sort()
  let bound = n ? abs[Math.min(n - 1, Math.max(0, Math.ceil(quantile * n) - 1))] : 0
  if (!(bound > 0)) bound = max
  const q = new Int8Array(n)
  if (!(bound > 0)) return { q, scale: 0, bound: 0 }
  const scale = bound / 127
  for (let i = 0; i < n; i++) {
    const x = Math.max(-bound, Math.min(bound, vector[i]))
    q[i] = Math.max(-127, Math.min(127, Math.round(x / scale)))
  }
  return { q, scale, bound }
}

export function dequantize(q, scale) {
  const out = new Float32Array(q.length)
  for (let i = 0; i < q.length; i++) out[i] = q[i] * scale
  return out
}

const u8 = (typed) => new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
const asInt8 = (blob) => new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength)
const asFloat32 = (blob) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))

/** The int8 rows in one contiguous block, scanned exactly. */
class Int8Index {
  constructor(dims) {
    this.dims = dims
    this.n = 0
    this.cap = 0
    this.q = new Int8Array(0)
    this.inv = new Float32Array(0)
    this.ids = new Float64Array(0)
    this.pos = new Map()
  }

  grow(min) {
    if (min <= this.cap) return
    const cap = Math.max(min, this.cap * 2, 1024)
    const q = new Int8Array(cap * this.dims)
    q.set(this.q.subarray(0, this.n * this.dims))
    const inv = new Float32Array(cap)
    inv.set(this.inv.subarray(0, this.n))
    const ids = new Float64Array(cap)
    ids.set(this.ids.subarray(0, this.n))
    Object.assign(this, { q, inv, ids, cap })
  }

  add(id, q) {
    if (this.pos.has(id)) this.remove(id)
    this.grow(this.n + 1)
    const r = this.n++
    this.q.set(q, r * this.dims)
    let s = 0
    for (let i = 0; i < q.length; i++) s += q[i] * q[i]
    this.inv[r] = s > 0 ? 1 / Math.sqrt(s) : 0
    this.ids[r] = id
    this.pos.set(id, r)
  }

  remove(id) {
    const r = this.pos.get(id)
    if (r === undefined) return false
    const last = this.n - 1
    if (r !== last) {
      this.q.copyWithin(r * this.dims, last * this.dims, (last + 1) * this.dims)
      this.inv[r] = this.inv[last]
      this.ids[r] = this.ids[last]
      this.pos.set(this.ids[r], r)
    }
    this.pos.delete(id)
    this.n = last
    return true
  }

  clear() {
    this.n = 0
    this.pos.clear()
  }

  /** Cosine of the unit query against every row: dot(qf, q_row) / |q_row| (the row's scale cancels). Best k. */
  topK(qf, k) {
    const { dims, q, inv, ids, n } = this
    k = Math.min(k, n)
    if (k <= 0) return []
    const bestS = new Float64Array(k).fill(-Infinity)
    const bestR = new Int32Array(k).fill(-1)
    let floor = -Infinity
    const d4 = dims - (dims % 4)
    for (let r = 0, base = 0; r < n; r++, base += dims) {
      let a = 0
      let b = 0
      let c = 0
      let d = 0
      let i = 0
      for (; i < d4; i += 4) {
        a += qf[i] * q[base + i]
        b += qf[i + 1] * q[base + i + 1]
        c += qf[i + 2] * q[base + i + 2]
        d += qf[i + 3] * q[base + i + 3]
      }
      for (; i < dims; i++) a += qf[i] * q[base + i]
      const s = (a + b + c + d) * inv[r]
      if (s <= floor) continue
      // insertion into the ascending best list (k is small: limit × 6)
      let j = 0
      while (j + 1 < k && bestS[j + 1] < s) {
        bestS[j] = bestS[j + 1]
        bestR[j] = bestR[j + 1]
        j++
      }
      bestS[j] = s
      bestR[j] = r
      floor = bestS[0]
    }
    const out = []
    for (let j = k - 1; j >= 0; j--) if (bestR[j] >= 0) out.push({ id: ids[bestR[j]], score: bestS[j] })
    return out
  }

  bytes() {
    return this.q.byteLength + this.inv.byteLength + this.ids.byteLength + this.pos.size * 48
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Fraymus' ranking steps (pure)

/**
 * Hybrid rerank (rag_service.ts rerankResults). Boosts only rows whose semantic score is at least 0.35:
 * keyword overlap √(matched/asked)·0.1·score, direct query terms (longer than 3 letters) √(ratio)·0.075·score, and
 * keywords in the title/section heading √(ratio)·0.1·score. Sorted by the final score.
 */
export function rerankResults(results, queryKeywords, originalQuery) {
  const qk = queryKeywords.map((k) => k.toLowerCase())
  const terms = String(originalQuery)
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 3)
  return results
    .map((r) => {
      let finalScore = r.score
      if (r.score < MIN_SEMANTIC_THRESHOLD) return { ...r, finalScore }
      const text = r.text.toLowerCase()
      const docKeywords = String(r.keywords ?? '')
        .toLowerCase()
        .split(' ')
        .filter(Boolean)
      const matching = qk.filter((kw) => docKeywords.includes(kw) || text.includes(kw))
      const overlap = matching.length / Math.max(qk.length, 1)
      const keywordBoost = Math.sqrt(overlap) * 0.1 * r.score
      if (terms.length > 0) {
        const direct = terms.filter((t) => text.includes(t)).length
        if (direct > 0) finalScore += Math.sqrt(direct / terms.length) * 0.075 * r.score
      }
      const heading = [r.title, r.section].filter(Boolean).join(' ').toLowerCase()
      if (heading) {
        const hits = qk.filter((kw) => heading.includes(kw)).length
        if (hits > 0) finalScore += Math.sqrt(hits / Math.max(qk.length, 1)) * 0.1 * r.score
      }
      finalScore = Math.min(1, finalScore + keywordBoost)
      return { ...r, finalScore }
    })
    .sort((a, b) => b.finalScore - a.finalScore)
}

/** Drop rows whose reranked score is under the floor (a floor of 0 or less keeps everything). */
export function applyRelevanceFloor(results, minFinalScore) {
  if (!(minFinalScore > 0)) return { survivors: results, belowFloor: 0 }
  const survivors = results.filter((r) => r.finalScore >= minFinalScore)
  return { survivors, belowFloor: results.length - survivors.length }
}

/** Greedy diversity: the n-th row from one document (counting from 0) is multiplied by 0.85^n. */
export function applySourceDiversity(results, penalty = DIVERSITY_PENALTY) {
  const counts = new Map()
  return results
    .map((r) => {
      const key = r.docId || r.source || 'unknown'
      const n = counts.get(key) || 0
      counts.set(key, n + 1)
      return { ...r, finalScore: r.finalScore * Math.pow(penalty, n) }
    })
    .sort((a, b) => b.finalScore - a.finalScore)
}

// ---------------------------------------------------------------------------------------------------------------
// Size

/**
 * Bytes a store of `chunks` vectors needs. RAM: the int8 row, its norm, its id and the id→row map entry.
 * Disk: int8 + float32 vectors, the text and keywords, and SQLite's row overhead (estimates).
 */
export function estimateSize({ chunks, dims, avgTextBytes = 2000 }) {
  chunks = Math.max(0, Math.floor(chunks))
  const ramPerChunk = dims + 4 + 8 + 48
  const diskPerChunk = dims + dims * 4 + 8 + avgTextBytes * 1.5 + 64
  return {
    chunks,
    dims,
    ramBytes: chunks * ramPerChunk,
    diskBytes: Math.round(chunks * diskPerChunk),
    /** What keeping float32 vectors in memory would need instead (Fraymus' "full" storage, without its graph). */
    float32RamBytes: chunks * (dims * 4 + 8 + 48),
  }
}

const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`

/** Whether the vectors fit the machine (kb_memory.ts kbStorageVerdict: 60 % of memory is the budget). */
export function storageVerdict({ chunks, dims, totalMemoryBytes = totalmem() }) {
  const { ramBytes } = estimateSize({ chunks, dims })
  const budgetBytes = Math.floor(totalMemoryBytes * MEMORY_BUDGET_SHARE)
  const ok = ramBytes <= budgetBytes
  return {
    level: ok ? 'ok' : 'too_large',
    chunks,
    neededBytes: ramBytes,
    budgetBytes,
    message: ok
      ? `The knowledge base needs about ${gb(ramBytes)} of memory; ${gb(budgetBytes)} is available for it.`
      : `The knowledge base needs about ${gb(ramBytes)} of memory, more than the ${gb(budgetBytes)} this machine ` +
        'can give it. Index fewer files, or rely on the offline library.',
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The store

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  chunk_count INTEGER NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  section_level INTEGER NOT NULL DEFAULT 2,
  text TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  q BLOB NOT NULL,
  scale REAL NOT NULL,
  f32 BLOB NOT NULL,
  UNIQUE (doc_id, idx)
);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);
`

/**
 * Open (or create) a store.
 * @param {object} opts
 * @param {string} opts.path   SQLite file, or ':memory:'
 * @param {() => number} [opts.now]
 * @param {number} [opts.quantile]  clip bound for int8 (default 0.99, Fraymus' setting); each vector keeps its own
 *   scale, so stores may mix values safely
 */
export function openStore({ path, now = () => Date.now(), quantile = QUANTILE } = {}) {
  if (!path) throw new TypeError('path is required')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
  db.exec(SCHEMA)

  const st = {
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    getDoc: db.prepare('SELECT * FROM documents WHERE id = ?'),
    listDocs: db.prepare('SELECT * FROM documents ORDER BY id'),
    upsertDoc: db.prepare(
      `INSERT INTO documents (id, title, source, content_hash, chunk_count, meta, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, source = excluded.source,
         content_hash = excluded.content_hash, chunk_count = excluded.chunk_count, meta = excluded.meta,
         updated_at = excluded.updated_at`
    ),
    deleteDoc: db.prepare('DELETE FROM documents WHERE id = ?'),
    chunkIdsOfDoc: db.prepare('SELECT id FROM chunks WHERE doc_id = ?'),
    deleteChunksOfDoc: db.prepare('DELETE FROM chunks WHERE doc_id = ?'),
    insertChunk: db.prepare(
      `INSERT INTO chunks (doc_id, idx, section, section_level, text, keywords, q, scale, f32)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    candidate: db.prepare(
      `SELECT c.id, c.doc_id, c.idx, c.section, c.text, c.keywords, c.f32, d.title, d.source
       FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.id = ?`
    ),
    countChunks: db.prepare('SELECT COUNT(*) AS n FROM chunks'),
    countDocs: db.prepare('SELECT COUNT(*) AS n FROM documents'),
    allQ: db.prepare('SELECT id, q FROM chunks'),
  }

  const meta = (key) => {
    const row = st.getMeta.get(key)
    return row ? JSON.parse(row.value) : null
  }
  const setMeta = (key, value) => st.setMeta.run(key, JSON.stringify(value))

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  let dims = meta('dims')
  let index = new Int8Index(dims ?? 0)
  if (dims) {
    const rows = st.allQ.all()
    index.grow(rows.length)
    for (const row of rows) index.add(Number(row.id), asInt8(row.q))
  }

  let bound = null // the current embedder's fingerprint
  let comparison = null // its comparison with the stored one

  function assertUsable() {
    if (!bound) throw new EmbedderNotBoundError()
    if (comparison.status !== 'same') throw new EmbedderMismatchError(comparison)
  }

  function setDims(d) {
    dims = d
    setMeta('dims', d)
    if (index.dims !== d) index = new Int8Index(d)
  }

  const store = {
    path,

    /**
     * Bind the embedder that will insert and search, by its fingerprint. A new store records it. Otherwise it is
     * compared with the stored one: "same" allows use; "different" refuses inserts and searches until confirmed or
     * re-indexed.
     */
    bindEmbedder(fp) {
      if (!fp?.vector?.length || !fp.dims) throw new TypeError('bindEmbedder needs a fingerprint')
      bound = fp
      const stored = meta('fingerprint')
      if (!stored) {
        if (st.countChunks.get().n > 0) {
          // vectors with no recorded embedder: nothing to compare with, so treat as different
          comparison = { status: 'different', by: 'unknown', cosine: 0, reason: 'the store has no recorded embedder' }
          return { ...comparison }
        }
        tx(() => {
          setMeta('fingerprint', fp)
          setDims(fp.dims)
        })
        comparison = { status: 'same', by: 'new', cosine: 1, reason: 'new store; embedder recorded' }
        return { ...comparison, status: 'new' }
      }
      comparison = compare(stored, fp)
      return { ...comparison }
    },

    /** The stored fingerprint and how the bound embedder compares with it. */
    embedderStatus() {
      return { stored: meta('fingerprint'), bound, comparison: comparison && { ...comparison } }
    },

    /**
     * The owner confirms the bound (different) embedder for the existing vectors: its fingerprint becomes the
     * store's. Refused when the dimension differs (those vectors cannot be searched by it at all).
     */
    confirmEmbedder() {
      if (!bound) throw new EmbedderNotBoundError()
      if (dims && bound.dims !== dims) {
        throw new RangeError(`cannot confirm a ${bound.dims}-dimension embedder for ${dims}-dimension vectors; re-index`)
      }
      const previous = meta('fingerprint')
      tx(() => {
        setMeta('fingerprint', bound)
        setMeta('confirmed', { at: now(), previousHash: previous?.hash ?? null, hash: bound.hash, model: bound.model })
        if (!dims) setDims(bound.dims)
      })
      comparison = { status: 'same', by: 'confirmed', cosine: comparison?.cosine ?? 1, reason: 'confirmed by the owner' }
      return { ...comparison }
    },

    /** Re-index: remove every document and chunk and record the bound embedder. The caller ingests again. */
    resetForEmbedder() {
      if (!bound) throw new EmbedderNotBoundError()
      tx(() => {
        db.exec('DELETE FROM chunks; DELETE FROM documents;')
        setMeta('fingerprint', bound)
        setMeta('reset', { at: now(), hash: bound.hash, model: bound.model })
        setDims(bound.dims)
      })
      index.clear()
      comparison = { status: 'same', by: 'reset', cosine: 1, reason: 'store emptied for this embedder' }
      return { ...comparison }
    },

    /** Throws EmbedderNotBoundError / EmbedderMismatchError unless the bound embedder may use this store. */
    assertUsable,

    getDocument(id) {
      const row = st.getDoc.get(id)
      return row ? { ...row, meta: JSON.parse(row.meta) } : null
    },

    listDocuments() {
      return st.listDocs.all().map((row) => ({ ...row, meta: JSON.parse(row.meta) }))
    },

    /**
     * Insert a document or replace all of its chunks, in one transaction.
     * @param {{id:string, title?:string, source?:string, contentHash:string, meta?:object}} doc
     * @param {{index?:number, text:string, section?:string, sectionLevel?:number, keywords?:string[]|string,
     *          vector:number[]|Float32Array}[]} chunks
     */
    replaceDocument(doc, chunks) {
      assertUsable()
      if (!doc?.id || !doc.contentHash) throw new TypeError('document needs id and contentHash')
      const prepared = chunks.map((c, i) => {
        if (c.vector?.length !== dims) {
          throw new RangeError(`chunk ${i}: expected a ${dims}-dimension vector, got ${c.vector?.length}`)
        }
        const f = normalize(c.vector)
        const { q, scale } = quantize(f, quantile)
        const keywords = Array.isArray(c.keywords) ? c.keywords.join(' ') : String(c.keywords ?? '')
        return { c, i, f, q, scale, keywords }
      })
      const t = now()
      const existing = st.getDoc.get(doc.id)
      let oldIds = []
      const newRows = []
      tx(() => {
        oldIds = st.chunkIdsOfDoc.all(doc.id).map((r) => Number(r.id))
        st.deleteChunksOfDoc.run(doc.id)
        st.upsertDoc.run(
          doc.id,
          doc.title ?? '',
          doc.source ?? '',
          doc.contentHash,
          prepared.length,
          JSON.stringify(doc.meta ?? {}),
          existing?.created_at ?? t,
          t
        )
        for (const p of prepared) {
          const r = st.insertChunk.run(
            doc.id,
            p.c.index ?? p.i,
            p.c.section ?? '',
            p.c.sectionLevel ?? 2,
            p.c.text,
            p.keywords,
            u8(p.q),
            p.scale,
            u8(p.f)
          )
          newRows.push({ id: Number(r.lastInsertRowid), q: p.q })
        }
      })
      for (const id of oldIds) index.remove(id)
      for (const r of newRows) index.add(r.id, r.q)
      return { id: doc.id, chunks: newRows.length, replaced: oldIds.length }
    },

    /** Delete a document and its chunks. Allowed with any embedder. Returns the number of chunks removed. */
    deleteDocument(id) {
      let ids = []
      tx(() => {
        ids = st.chunkIdsOfDoc.all(id).map((r) => Number(r.id))
        st.deleteDoc.run(id)
      })
      for (const cid of ids) index.remove(cid)
      return ids.length
    },

    /**
     * The dense stage only: exact int8 cosine over all rows, then float32 re-score of the best k × oversampling.
     * @returns {{id:number, score:number, int8Score:number}[]} best first, at most k
     */
    searchDense(queryVector, { k = DEFAULT_LIMIT, oversampling = OVERSAMPLING, rescore = true } = {}) {
      assertUsable()
      if (queryVector?.length !== dims) {
        throw new RangeError(`expected a ${dims}-dimension query, got ${queryVector?.length}`)
      }
      if (index.n === 0) return []
      const qf = normalize(queryVector)
      const cands = index.topK(qf, rescore ? k * oversampling : k)
      if (!rescore) return cands.map((c) => ({ id: c.id, score: c.score, int8Score: c.score }))
      const out = cands.map((c) => {
        const row = st.candidate.get(c.id)
        const f = asFloat32(row.f32)
        let s = 0
        for (let i = 0; i < dims; i++) s += qf[i] * f[i]
        return { id: c.id, score: s, int8Score: c.score, row }
      })
      out.sort((a, b) => b.score - a.score)
      return out.slice(0, k)
    },

    /**
     * Fraymus' search: dense candidates (limit × 3, re-scored), score threshold, keyword rerank, relevance floor,
     * source diversity, best `limit`.
     * @param {number[]|Float32Array} queryVector
     * @param {object} [opts]
     * @param {string} [opts.queryText]   the question as asked (direct-term boost)
     * @param {string[]} [opts.keywords]  query keywords (default: extracted from queryText)
     * @param {object} [opts.stages]      filled with the dense, reranked and diversified lists (for evaluation)
     */
    search(queryVector, opts = {}) {
      const {
        limit = DEFAULT_LIMIT,
        scoreThreshold = DEFAULT_SCORE_THRESHOLD,
        minFinalScore = 0,
        queryText = '',
        keywords = null,
        oversampling = OVERSAMPLING,
        candidateMultiplier = CANDIDATE_MULTIPLIER,
        rescore = true,
        stages = null,
      } = opts
      const dense = store
        .searchDense(queryVector, { k: limit * candidateMultiplier, oversampling, rescore })
        .filter((c) => c.score >= scoreThreshold)
      const rows = dense.map((c) => {
        const row = c.row ?? st.candidate.get(c.id)
        return {
          chunkId: c.id,
          docId: row.doc_id,
          index: Number(row.idx),
          title: row.title,
          source: row.source,
          section: row.section,
          text: row.text,
          keywords: row.keywords,
          score: c.score,
        }
      })
      const qk = keywords ?? extractKeywords(queryText)
      const reranked = rerankResults(rows, qk, queryText)
      const { survivors, belowFloor } = applyRelevanceFloor(reranked, minFinalScore)
      const diverse = applySourceDiversity(survivors)
      if (stages) {
        const brief = (list, key) => list.slice(0, limit).map((r) => ({ chunkId: r.chunkId, docId: r.docId, score: r[key] }))
        stages.dense = brief(rows, 'score')
        stages.reranked = brief(reranked, 'finalScore')
        stages.diversified = brief(diverse, 'finalScore')
        stages.candidates = rows.length
        stages.belowFloor = belowFloor
      }
      return diverse.slice(0, limit).map((r) => ({
        chunkId: r.chunkId,
        docId: r.docId,
        index: r.index,
        title: r.title,
        source: r.source,
        section: r.section,
        text: r.text,
        score: r.finalScore,
        semanticScore: r.score,
      }))
    },

    count() {
      return index.n
    },

    stats() {
      const chunks = st.countChunks.get().n
      let diskBytes = 0
      if (path !== ':memory:') {
        for (const p of [path, `${path}-wal`, `${path}-shm`]) {
          try {
            diskBytes += statSync(p).size
          } catch {
            // file not there
          }
        }
      }
      return {
        documents: st.countDocs.get().n,
        chunks,
        dims,
        ramBytes: index.bytes(),
        diskBytes,
        estimate: dims ? estimateSize({ chunks, dims }) : null,
      }
    },

    close() {
      db.close()
    },
  }
  return store
}
