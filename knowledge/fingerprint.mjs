// Behaviour adapted from Fraymus Ultimate admin/app/utils/host_ai.ts and admin/app/services/ollama_service.ts (embedServer) (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// The embedder check. Every vector in a store was made by one embedding model; a different model (or a different
// build of the same name) searches nonsense with no error anywhere. Fraymus decides identity by output: both
// embedders embed one fixed sentence and are the same when the cosine of the two vectors is at least 0.9999.
// Here the fingerprint of the embedder that built a store is kept with the store, and every embedder that wants to
// use the store is compared with it (see store.mjs: bindEmbedder / confirmEmbedder / resetForEmbedder).

import { createHash } from 'node:crypto'

export const PROBE_TEXT = 'Boil water for at least one minute to make it safe to drink.'
export const SAME_OUTPUT = 0.9999

/** Cosine similarity; 0 when either vector is empty, all zeros, or the lengths differ. */
export function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0
  let d = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? d / Math.sqrt(na * nb) : 0
}

/** sha256 of the vector as little-endian float32, hex. Equal hashes mean bit-identical output. */
export function vectorHash(vector) {
  const f = Float32Array.from(vector)
  return createHash('sha256').update(new Uint8Array(f.buffer, f.byteOffset, f.byteLength)).digest('hex')
}

/**
 * Embed the probe sentence (no task prefix, as Fraymus compares servers) and describe the embedder.
 * @returns {Promise<{model:string, dims:number, hash:string, vector:number[], probe:string, takenAt:string}>}
 */
export async function takeFingerprint(embedder, { now = () => new Date() } = {}) {
  const [vector] = await embedder.embed([PROBE_TEXT], { role: 'raw' })
  return {
    model: embedder.model,
    dims: vector.length,
    hash: vectorHash(vector),
    vector: Array.from(vector),
    probe: PROBE_TEXT,
    takenAt: now().toISOString(),
  }
}

/**
 * Compare the fingerprint a store was built with to the current embedder's.
 * Identity is by output, not by name: a renamed copy of the same weights is "same"; one name with other weights is
 * "different".
 * @returns {{status:'same'|'different', by:'hash'|'output'|'dims', cosine:number, reason:string}}
 */
export function compare(stored, current) {
  if (!stored || !current) throw new TypeError('compare needs two fingerprints')
  if (stored.dims !== current.dims) {
    return {
      status: 'different',
      by: 'dims',
      cosine: 0,
      reason: `the store holds ${stored.dims}-dimension vectors; this embedder makes ${current.dims}`,
    }
  }
  if (stored.hash && stored.hash === current.hash) {
    return { status: 'same', by: 'hash', cosine: 1, reason: 'identical output for the probe sentence' }
  }
  const c = cosine(stored.vector, current.vector)
  return c >= SAME_OUTPUT
    ? { status: 'same', by: 'output', cosine: c, reason: `same output for the probe sentence (cosine ${c.toFixed(6)})` }
    : {
        status: 'different',
        by: 'output',
        cosine: c,
        reason: `different output for the probe sentence (cosine ${c.toFixed(6)} < ${SAME_OUTPUT})`,
      }
}
