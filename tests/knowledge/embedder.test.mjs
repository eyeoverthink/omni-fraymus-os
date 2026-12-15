import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createEmbedder, EmbedError, DimensionError } from '../../knowledge/embedder.mjs'
import { startFakeEmbedServer } from './helpers/fakes.mjs'

let srv
before(async () => {
  srv = await startFakeEmbedServer({ dims: 64 })
})
after(async () => {
  await srv.close()
})

const reset = (o = {}) => {
  srv.requests.length = 0
  srv.set({ dims: 64, seed: 'A', noise: 0, delayMs: 0, dropNext: 0, failStatus: null, contextLimitChars: null, shuffle: false, ...o })
}

test('ollama: nomic prefixes, request shape, batches of 8, vectors in order', async () => {
  reset()
  const e = createEmbedder({ kind: 'ollama', baseUrl: `${srv.url}/`, model: 'nomic-embed-text:v1.5' })
  const texts = Array.from({ length: 20 }, (_, i) => `text number ${i}`)
  const out = await e.embedDocuments(texts)
  assert.equal(out.length, 20)
  assert.equal(srv.requests.length, 3, '20 inputs in batches of 8 = 3 requests')
  assert.deepEqual(
    srv.requests.map((r) => r.body.input.length),
    [8, 8, 4]
  )
  const first = srv.requests[0]
  assert.equal(first.url, '/api/embed')
  assert.equal(first.body.model, 'nomic-embed-text:v1.5')
  assert.equal(first.body.truncate, true)
  assert.equal(first.body.options.num_ctx, 8192)
  assert.equal(first.body.input[0], 'search_document: text number 0')
  for (let i = 0; i < 20; i++) assert.deepEqual(out[i], srv.vector(texts[i]))
  assert.equal(e.dims, 64)

  srv.requests.length = 0
  await e.embedQuery('where is water')
  assert.equal(srv.requests[0].body.input[0], 'search_query: where is water')
  srv.requests.length = 0
  await e.embed(['raw text'], { role: 'raw' })
  assert.equal(srv.requests[0].body.input[0], 'raw text')
})

test('openai-compatible: /v1/embeddings, bearer key, no prefixes for other models, rows sorted by index', async () => {
  reset({ shuffle: true })
  for (const baseUrl of [srv.url, `${srv.url}/v1`]) {
    srv.requests.length = 0
    const e = createEmbedder({ kind: 'openai', baseUrl, model: 'text-embed-small', apiKey: 'sk-test-123' })
    const out = await e.embedDocuments(['alpha', 'beta', 'gamma'])
    assert.equal(srv.requests.length, 1)
    const r = srv.requests[0]
    assert.equal(r.url, '/v1/embeddings')
    assert.equal(r.headers.authorization, 'Bearer sk-test-123')
    assert.equal(r.body.encoding_format, 'float')
    assert.deepEqual(r.body.input, ['alpha', 'beta', 'gamma'])
    assert.deepEqual(out, ['alpha', 'beta', 'gamma'].map((t) => srv.vector(t)))
  }
  const noKey = createEmbedder({ kind: 'openai', baseUrl: srv.url, model: 'm' })
  srv.requests.length = 0
  await noKey.embedQuery('x')
  assert.equal(srv.requests[0].headers.authorization, undefined)
})

test('connection errors are retried; HTTP errors are not', async () => {
  reset({ dropNext: 2 })
  const e = createEmbedder({ baseUrl: srv.url, retries: 2, retryDelayMs: 5 })
  const v = await e.embedQuery('hello')
  assert.equal(v.length, 64)
  assert.equal(srv.requests.length, 3, 'two dropped connections, then an answer')

  reset({ dropNext: 5 })
  const noRetry = createEmbedder({ baseUrl: srv.url, retries: 0 })
  await assert.rejects(noRetry.embedQuery('hello'), (err) => err instanceof EmbedError && err.code !== 'TIMEOUT')
  assert.equal(srv.requests.length, 1)

  reset({ failStatus: 500 })
  await assert.rejects(e.embedQuery('hello'), (err) => err instanceof EmbedError && err.status === 500)
  assert.equal(srv.requests.length, 1, 'a server error is not retried')
})

test('a refused connection is retried, then reported with its code', async () => {
  const gone = await startFakeEmbedServer()
  const url = gone.url
  await gone.close()
  const e = createEmbedder({ baseUrl: url, retries: 1, retryDelayMs: 5 })
  await assert.rejects(e.embedQuery('x'), (err) => err instanceof EmbedError && err.code === 'ECONNREFUSED')
})

test('timeout: a slow answer fails with TIMEOUT and is not retried', async () => {
  reset({ delayMs: 400 })
  const e = createEmbedder({ baseUrl: srv.url, timeoutMs: 100, retries: 3 })
  const t0 = Date.now()
  await assert.rejects(e.embedQuery('slow'), (err) => err instanceof EmbedError && err.code === 'TIMEOUT')
  assert.ok(Date.now() - t0 < 380, 'gave up at the timeout')
  assert.equal(srv.requests.length, 1)
  await new Promise((r) => setTimeout(r, 450)) // let the server finish its delayed answer
})

test('dimension check: configured dims, and a server that changes dims', async () => {
  reset()
  const fixed = createEmbedder({ baseUrl: srv.url, dims: 32 })
  await assert.rejects(fixed.embedQuery('x'), (err) => err instanceof DimensionError && err.expected === 32 && err.got === 64)

  const e = createEmbedder({ baseUrl: srv.url })
  await e.embedQuery('first')
  assert.equal(e.dims, 64)
  srv.set({ dims: 48 })
  await assert.rejects(e.embedQuery('second'), DimensionError)
})

test('context-length overflow: retried once with inputs cut to 2000 characters', async () => {
  reset({ contextLimitChars: 2500 })
  const e = createEmbedder({ baseUrl: srv.url, model: 'plain-model' })
  const long = 'word '.repeat(700) // 3500 characters
  const [v] = await e.embedDocuments([long])
  assert.equal(v.length, 64)
  assert.equal(srv.requests.length, 2)
  assert.equal(srv.requests[0].body.input[0].length, 3500)
  assert.equal(srv.requests[1].body.input[0].length, 2000)

  reset()
  srv.requests.length = 0
  await e.embedDocuments(['x'.repeat(5000)])
  assert.equal(srv.requests[0].body.input[0].length, 4000, 'inputs are capped at 4000 characters')
})
