// Behaviour adapted from Fraymus Ultimate admin/app/services/ollama_service.ts (embed, _embedWithFallback) and admin/app/services/rag_service.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Embedding client for Ollama (POST /api/embed) and OpenAI-compatible servers (POST /v1/embeddings).
// - nomic-embed-text gets its task prefixes ("search_document: " / "search_query: "), as in Fraymus.
// - Inputs are capped at 4000 characters; a "context length exceeded" answer is retried once with inputs cut to
//   2000 characters (Fraymus #881), so an oversized chunk is embedded truncated instead of dropped.
// - Requests are sent in batches (8 by default, Fraymus' EMBEDDING_BATCH_SIZE), each with a timeout.
// - Only connection errors (refused, reset, DNS) are retried; an HTTP error or a timeout is not, because the server
//   did receive the request and repeating it would only repeat the cost.
// - Every vector is checked: finite numbers, one per input, and the same dimension as the first one seen (or the
//   configured `dims`).

import { SEARCH_DOCUMENT_PREFIX, SEARCH_QUERY_PREFIX } from './text.mjs'

export const DEFAULT_OLLAMA_MODEL = 'nomic-embed-text:v1.5'
export const EMBED_MAX_INPUT_CHARS = 4000
export const EMBED_CONTEXT_SAFE_CHARS = 2000
export const DEFAULT_BATCH_SIZE = 8
export const DEFAULT_TIMEOUT_MS = 60_000

export class EmbedError extends Error {
  constructor(message, { status = null, code = null, body = null, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'EmbedError'
    this.status = status
    this.code = code
    this.body = body
  }
}

export class DimensionError extends Error {
  constructor(message, { expected, got } = {}) {
    super(message)
    this.name = 'DimensionError'
    this.expected = expected
    this.got = got
  }
}

const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
])

/** The low-level error code behind a failed fetch, or null. */
function errorCode(err) {
  let e = err
  for (let depth = 0; e && depth < 5; depth++) {
    if (typeof e.code === 'string' && e.code) return e.code
    e = e.cause
  }
  return null
}

/** True when the request never got an answer because the connection failed (not a timeout, not an HTTP error). */
export function isConnectionError(err) {
  if (!err || err instanceof EmbedError || err.name === 'TimeoutError' || err.name === 'AbortError') return false
  const code = errorCode(err)
  if (code) return CONNECTION_CODES.has(code)
  // undici reports a dropped socket as TypeError("fetch failed") with "other side closed" as the cause.
  return err instanceof TypeError && /fetch failed/i.test(err.message)
}

/** True when the server refused an input for being longer than the model's context. */
export function isContextLengthError(err) {
  const hay = `${err?.message ?? ''} ${err?.body ?? ''}`.toLowerCase()
  return (hay.includes('context length') && hay.includes('exceed')) || hay.includes('input length exceeds')
}

function resolvePrefixes(prefixes, model) {
  if (prefixes === 'auto' || prefixes === undefined) {
    return /nomic-embed/i.test(model)
      ? { document: SEARCH_DOCUMENT_PREFIX, query: SEARCH_QUERY_PREFIX }
      : { document: '', query: '' }
  }
  if (!prefixes) return { document: '', query: '' }
  return { document: prefixes.document ?? '', query: prefixes.query ?? '' }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param {object} opts
 * @param {'ollama'|'openai'} [opts.kind]
 * @param {string} opts.baseUrl   e.g. http://127.0.0.1:11434 (Ollama) or http://host:4000 / http://host:4000/v1
 * @param {string} [opts.model]
 * @param {string} [opts.apiKey]  bearer key for OpenAI-compatible servers
 * @param {number} [opts.dims]    expected dimension; otherwise the first answer fixes it
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.batchSize]
 * @param {number} [opts.retries]  extra attempts after a connection error
 * @param {number} [opts.retryDelayMs]
 * @param {'auto'|null|{document?:string, query?:string}} [opts.prefixes]
 * @param {number} [opts.maxInputChars]
 * @param {typeof fetch} [opts.fetch]
 */
export function createEmbedder(opts = {}) {
  const kind = opts.kind ?? 'ollama'
  if (kind !== 'ollama' && kind !== 'openai') throw new TypeError(`unknown embedder kind: ${kind}`)
  if (!opts.baseUrl) throw new TypeError('baseUrl is required')
  const model = opts.model ?? (kind === 'ollama' ? DEFAULT_OLLAMA_MODEL : null)
  if (!model) throw new TypeError('model is required')
  const baseUrl = String(opts.baseUrl).replace(/\/+$/, '')
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE)
  const retries = Math.max(0, opts.retries ?? 2)
  const retryDelayMs = opts.retryDelayMs ?? 250
  const maxInputChars = opts.maxInputChars ?? EMBED_MAX_INPUT_CHARS
  const fetchImpl = opts.fetch ?? globalThis.fetch
  const prefixes = resolvePrefixes(opts.prefixes, model)
  let dims = opts.dims ?? null

  const endpoint =
    kind === 'ollama'
      ? `${baseUrl}/api/embed`
      : baseUrl.endsWith('/v1')
        ? `${baseUrl}/embeddings`
        : `${baseUrl}/v1/embeddings`
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`

  async function post(body) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const text = await res.text()
        if (!res.ok) {
          throw new EmbedError(`${endpoint} answered ${res.status}: ${text.slice(0, 300)}`, {
            status: res.status,
            body: text,
          })
        }
        try {
          return JSON.parse(text)
        } catch {
          throw new EmbedError(`${endpoint} did not answer JSON`, { status: res.status, body: text.slice(0, 300) })
        }
      } catch (err) {
        if (isConnectionError(err) && attempt < retries) {
          await sleep(retryDelayMs * (attempt + 1))
          continue
        }
        if (err instanceof EmbedError) throw err
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new EmbedError(`${endpoint} did not answer within ${timeoutMs} ms`, { code: 'TIMEOUT', cause: err })
        }
        throw new EmbedError(`${endpoint} could not be reached: ${err?.message ?? err}`, {
          code: errorCode(err) ?? 'CONNECTION',
          cause: err,
        })
      }
    }
  }

  function check(vectors, count) {
    if (!Array.isArray(vectors) || vectors.length !== count) {
      throw new EmbedError(`expected ${count} vectors, got ${Array.isArray(vectors) ? vectors.length : 'none'}`)
    }
    for (const v of vectors) {
      if (!Array.isArray(v) || v.length === 0) throw new EmbedError('the server answered an empty vector')
      if (dims === null) dims = v.length
      if (v.length !== dims) {
        throw new DimensionError(`expected ${dims}-dimension vectors, got ${v.length}`, {
          expected: dims,
          got: v.length,
        })
      }
      for (const x of v) {
        if (typeof x !== 'number' || !Number.isFinite(x)) throw new EmbedError('the server answered a non-number')
      }
    }
    return vectors
  }

  async function embedBatch(inputs) {
    if (kind === 'ollama') {
      const json = await post({ model, input: inputs, truncate: true, options: { num_ctx: 8192 } })
      return check(json?.embeddings, inputs.length)
    }
    const json = await post({ model, input: inputs, encoding_format: 'float' })
    if (!Array.isArray(json?.data)) throw new EmbedError('/v1/embeddings answer has no data array')
    const rows = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    return check(
      rows.map((r) => r.embedding),
      inputs.length
    )
  }

  async function embedWithCap(inputs) {
    const cap = (n) => inputs.map((s) => (s.length > n ? s.slice(0, n) : s))
    try {
      return await embedBatch(cap(maxInputChars))
    } catch (err) {
      if (!isContextLengthError(err)) throw err
      return embedBatch(cap(Math.min(maxInputChars, EMBED_CONTEXT_SAFE_CHARS)))
    }
  }

  /**
   * Embed texts. role "document" and "query" add the model's task prefix; "raw" sends the text as is.
   * @returns {Promise<number[][]>}
   */
  async function embed(texts, { role = 'document', onBatch } = {}) {
    if (!Array.isArray(texts)) throw new TypeError('texts must be an array')
    if (texts.length === 0) return []
    const prefix = role === 'query' ? prefixes.query : role === 'document' ? prefixes.document : ''
    const inputs = texts.map((t) => prefix + String(t))
    const out = []
    for (let i = 0; i < inputs.length; i += batchSize) {
      const batch = inputs.slice(i, i + batchSize)
      out.push(...(await embedWithCap(batch)))
      onBatch?.({ done: Math.min(i + batchSize, inputs.length), total: inputs.length })
    }
    return out
  }

  return {
    kind,
    model,
    baseUrl,
    prefixes,
    get dims() {
      return dims
    },
    embed,
    embedDocuments: (texts, o) => embed(texts, { ...o, role: 'document' }),
    embedQuery: async (text) => (await embed([text], { role: 'query' }))[0],
    /** Load the model on the server (one tiny query), as Fraymus' warmEmbeddingModel does. */
    warm: async () => {
      await embed(['ok'], { role: 'query' })
    },
  }
}
