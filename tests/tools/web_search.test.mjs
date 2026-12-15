// Adapted from Fraymus Ultimate admin/tests/unit/web_search_tool.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { webSearch, searchUrl, cleanResults } from '../../tools/web_search.mjs'

/** A fake SearXNG: answers /search with whatever `reply(url)` returns ({status, body} or a hang). */
async function fakeSearxng(reply) {
  const seen = []
  const srv = http.createServer((req, res) => {
    seen.push(req.url)
    const r = reply(new URL(req.url, 'http://x'))
    if (r === 'hang') return
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(r.body ?? {}))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return {
    baseUrl: `http://127.0.0.1:${srv.address().port}/`,
    seen,
    close: () => new Promise((r) => (srv.closeAllConnections(), srv.close(() => r()))),
  }
}
const now = () => new Date('2026-12-08T14:00:00Z')

test('returns the top 6 results with urls, asking SearXNG for JSON', async () => {
  const results = Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, url: `https://example.org/${i}`, content: `  snippet   ${i} ` }))
  const s = await fakeSearxng(() => ({ body: { results } }))
  try {
    const r = await webSearch('top news today', { baseUrl: s.baseUrl, now })
    assert.equal(r.ok, true)
    assert.equal(r.status, 'ok')
    assert.equal(s.seen[0], '/search?q=top%20news%20today&format=json&safesearch=1')
    assert.equal(r.results.length, 6)
    assert.deepEqual(r.results[0], { title: 'T0', url: 'https://example.org/0', snippet: 'snippet 0' })
    assert.equal(r.retrievedAt, '2026-12-08T14:00:00.000Z')
    assert.equal(r.summary, '6 results')
    assert.match(r.note, /browse_url/)
  } finally {
    await s.close()
  }
})

test('no internet: every engine unresponsive is "offline", not "no results"', async () => {
  const s = await fakeSearxng(() => ({ body: { results: [], unresponsive_engines: [['google', 'timeout'], ['duckduckgo', 'connection error']] } }))
  try {
    const r = await webSearch('x', { baseUrl: s.baseUrl })
    assert.equal(r.ok, false)
    assert.equal(r.status, 'offline')
    assert.match(r.message, /offline/)
  } finally {
    await s.close()
  }
})

test('SearXNG down or erroring is "unavailable" and never throws', async () => {
  const down = await webSearch('x', { baseUrl: 'http://127.0.0.1:9', timeoutMs: 2000 })
  assert.equal(down.status, 'unavailable')
  assert.equal(down.ok, false)
  const s = await fakeSearxng(() => ({ status: 403, body: {} }))
  try {
    const r = await webSearch('x', { baseUrl: s.baseUrl })
    assert.equal(r.status, 'unavailable')
    assert.match(r.message, /HTTP 403/)
  } finally {
    await s.close()
  }
  const thrown = await webSearch('x', { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND searxng') } })
  assert.equal(thrown.status, 'unavailable')
})

test('a slow SearXNG is cut off by the timeout', async () => {
  const s = await fakeSearxng(() => 'hang')
  try {
    const t0 = Date.now()
    const r = await webSearch('x', { baseUrl: s.baseUrl, timeoutMs: 150 })
    assert.equal(r.status, 'unavailable')
    assert.ok(Date.now() - t0 < 3000)
  } finally {
    await s.close()
  }
})

test('empty or oversized query, and genuinely empty results', async () => {
  assert.equal((await webSearch('  ')).status, 'invalid')
  assert.equal((await webSearch('q'.repeat(501))).status, 'invalid')
  const s = await fakeSearxng(() => ({ body: { results: [], unresponsive_engines: [] } }))
  try {
    const none = await webSearch('zzqx', { baseUrl: s.baseUrl })
    assert.equal(none.status, 'no_results')
    assert.equal(none.ok, true)
  } finally {
    await s.close()
  }
})

test('500-character snippets, duplicates and non-web URLs dropped, multi-engine hits marked, dates kept', () => {
  const results = [
    { title: 'A', url: 'https://a.example/x/', content: 'z'.repeat(800), engines: ['google', 'bing'], publishedDate: '2026-12-01' },
    { title: 'A again', url: 'http://A.example/x', content: 'dup' },
    { title: 'Bad', url: 'javascript:alert(1)', content: '' },
    { title: 'Ftp', url: 'ftp://x/y', content: '' },
    null,
    ...Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, url: `https://e.example/${i}`, content: 's' })),
  ]
  const out = cleanResults({ results })
  assert.equal(out.length, 6)
  assert.equal(out[0].engines, 2)
  assert.equal(out[0].published, '2026-12-01')
  assert.ok(out[0].snippet.startsWith('z'.repeat(500) + '\n...[truncated 300 characters]'))
  assert.ok(!out.some((x) => ['A again', 'Bad', 'Ftp'].includes(x.title)))
  assert.deepEqual(cleanResults({}), [])
})

test('category and time range reach SearXNG only when they are known values', () => {
  assert.match(searchUrl('http://s', 'q', { category: 'news', timeRange: 'day' }), /&categories=news&time_range=day$/)
  assert.match(searchUrl('http://s', 'q', { category: 'evil&x=1', timeRange: 'forever' }), /safesearch=1$/)
  assert.equal(searchUrl('http://s///', 'a&b=c'), 'http://s/search?q=a%26b%3Dc&format=json&safesearch=1')
})

test('maxResults can lower the count but never raise it above 6', async () => {
  const results = Array.from({ length: 10 }, (_, i) => ({ title: `T${i}`, url: `https://e.example/${i}`, content: 's' }))
  const s = await fakeSearxng(() => ({ body: { results } }))
  try {
    assert.equal((await webSearch('q', { baseUrl: s.baseUrl, maxResults: 2 })).results.length, 2)
    assert.equal((await webSearch('q', { baseUrl: s.baseUrl, maxResults: 50 })).results.length, 6)
  } finally {
    await s.close()
  }
})
