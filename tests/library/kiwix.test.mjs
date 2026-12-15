// The Kiwix client (library/kiwix.mjs, adapted from Fraymus Ultimate library_search_service.ts) against a local
// kiwix-serve stand-in on 127.0.0.1: catalog, search (RSS and HTML), suggestions, pages, limits and errors, and the
// library answer for a question.
import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { createKiwixClient, KiwixError, htmlResults } from '../../library/index.mjs'
import { startKiwix, WIKI, MED, FR, NOINDEX } from './helpers/kiwix_fixture.mjs'

let kiwix
before(async () => {
  kiwix = await startKiwix()
})
after(() => kiwix?.close())

const client = (opts = {}) => createKiwixClient(kiwix.url, { timeoutMs: 3000, ...opts })

test('listBooks reads the OPDS catalog: name, path, title, language, article count, full-text flag', async () => {
  const c = client()
  const books = await c.listBooks()
  assert.deepEqual(
    books.map((b) => b.path),
    [WIKI, MED, FR, NOINDEX],
    'the entry whose content path is ".." is dropped'
  )
  const w = books[0]
  assert.deepEqual(w, {
    name: 'wikipedia_en_all',
    path: WIKI,
    pathPrefix: `/content/${WIKI}`,
    title: 'Wikipedia & friends',
    language: 'eng',
    articleCount: 6789012,
    fullText: true,
    updated: '2024-01-15T00:00:00Z',
    id: 'urn:uuid:1',
  })
  assert.equal(books[3].fullText, false)
  assert.equal(books[2].title, 'Wikipédia')
  const before = kiwix.requests.length
  await c.listBooks()
  assert.equal(kiwix.requests.length, before, 'the catalog is cached')
  await c.listBooks({ fresh: true })
  assert.equal(kiwix.requests.length, before + 1)
})

test('search: the main language\'s indexed books, RSS results, hits only from the books asked', async () => {
  const c = client()
  const hits = await c.search('water purification', { limit: 10 })
  const req = kiwix.requests.findLast((u) => u.pathname === '/search')
  assert.deepEqual(req.searchParams.getAll('books.name'), [WIKI, MED], 'English indexed books only, not French or unindexed')
  assert.equal(req.searchParams.get('pattern'), 'water purification')
  assert.equal(req.searchParams.get('format'), 'xml')
  assert.equal(req.searchParams.get('pageLength'), '10')
  assert.deepEqual(
    hits.map((h) => h.title),
    ['Bleeding time', 'Water', 'Water purification', 'Café du Monde']
  )
  assert.deepEqual(hits[2], {
    book: WIKI,
    title: 'Water purification',
    path: 'A/Water_purification',
    snippet: '...the water purification boiling river water...',
  })
  assert.equal(hits[3].path, 'A/Café du Monde', 'paths are decoded')
  const two = await c.search('water', { limit: 2 })
  assert.equal(two.length, 2)
  const fr = await c.search('eau', { books: [FR] })
  assert.deepEqual(kiwix.requests.findLast((u) => u.pathname === '/search').searchParams.getAll('books.name'), [FR])
  assert.deepEqual(fr, [])
  assert.deepEqual(await c.search('   '), [], 'an empty query asks nothing')
  await assert.rejects(c.search('x', { books: ['../etc'] }), (e) => e instanceof KiwixError && e.code === 'bad_input')
  await assert.rejects(c.search('x', { books: [WIKI, FR] }), (e) => e.code === 'http' && e.status === 400, 'kiwix refuses mixed languages')
})

test('search falls back to the HTML result page on servers without format=xml', async () => {
  kiwix.setSearchMode('html')
  try {
    const hits = await client().search('water', { limit: 5 })
    assert.deepEqual(
      hits.map((h) => [h.title, h.path]),
      [
        ['Bleeding time', 'A/Bleeding_time'],
        ['Water', 'A/Water'],
        ['Water purification', 'A/Water_purification'],
        ['Café du Monde', 'A/Café du Monde'],
      ],
      'the header link is not a result; another book\'s hit is dropped'
    )
    assert.equal(hits[2].snippet, '...boiling river water...')
  } finally {
    kiwix.setSearchMode('rss')
  }
  assert.deepEqual(htmlResults('<html>no results</html>'), [])
})

test('a kiwix-serve under a root location ("/kiwix") works the same', async () => {
  const c = createKiwixClient(`${kiwix.url}/kiwix/`, { timeoutMs: 3000 })
  const books = await c.listBooks()
  assert.equal(books[0].path, WIKI)
  const hits = await c.search('water')
  assert.equal(hits[2].path, 'A/Water_purification')
  const page = await c.fetchPage(WIKI, hits[2].path)
  assert.equal(page.title, 'Water purification')
  assert.ok(kiwix.requests.some((u) => u.pathname === `/kiwix/content/${WIKI}/A/Water_purification`))
})

test('suggest returns titles, article paths and kinds', async () => {
  const s = await client().suggest('Bell Rock', WIKI)
  assert.deepEqual(s, [
    { title: 'Bell Rock Lighthouse', path: 'A/Bell_Rock_Lighthouse', kind: 'path' },
    { title: 'Bell Rock', path: 'A/Bell_Rock', kind: 'path' },
    { title: 'bell rock', path: null, kind: 'pattern' },
  ])
  const req = kiwix.requests.findLast((u) => u.pathname === '/suggest')
  assert.equal(req.searchParams.get('content'), WIKI)
  assert.equal(req.searchParams.get('term'), 'Bell Rock')
  await assert.rejects(client().suggest('x', 'a/b'), (e) => e.code === 'bad_input')
})

test('fetchPage gives the title, the HTML, the readable text and the opening', async () => {
  const page = await client().fetchPage(WIKI, 'A/Water_purification')
  assert.equal(page.title, 'Water purification')
  assert.match(page.html, /^<!DOCTYPE html>/)
  assert.match(page.text, /^Water purification\nInfobox text/)
  assert.match(page.text, /\nBoiling\nFiltration\n/)
  assert.match(page.text, /Methods\nLater section text/)
  assert.match(page.text, /Method \| Time\nBoil \| 1 min/)
  assert.doesNotMatch(page.text, /color:red|not text|\[1\]/)
  assert.match(page.opening, /^Water purification is the process .* from water\. The goal/)
  assert.match(page.opening, /safe to drink\.$/)
  assert.doesNotMatch(page.opening, /Infobox|Later section/)
  const cafe = await client().fetchPage(WIKI, 'A/Café du Monde')
  assert.equal(cafe.title, 'Café du Monde')
  // a same-server redirect is followed
  const moved = await client().fetchPage(WIKI, 'A/Old_name')
  assert.equal(moved.title, 'Water purification')
})

test('unsafe paths are refused before any request', async () => {
  const c = client()
  const n = kiwix.requests.length
  for (const p of ['../../etc/passwd', 'A/../../x', 'A//B', './A']) {
    await assert.rejects(c.fetchPage(WIKI, p), (e) => e instanceof KiwixError && e.code === 'bad_input', p)
  }
  await assert.rejects(c.fetchPage('..', 'A/B'), (e) => e.code === 'bad_input')
  await assert.rejects(c.fetchPage('a\\b', 'A/B'), (e) => e.code === 'bad_input')
  assert.equal(kiwix.requests.length, n)
  assert.throws(() => createKiwixClient('file:///etc'), (e) => e.code === 'bad_input')
  assert.throws(() => createKiwixClient('not a url'), (e) => e.code === 'bad_input')
})

test('timeouts, size caps, HTTP errors, foreign redirects and an unreachable server fail clearly', async () => {
  const t0 = Date.now()
  await assert.rejects(client({ timeoutMs: 200 }).fetchPage(WIKI, 'A/Slow'), (e) => e.code === 'timeout' && /within 200 ms/.test(e.message))
  assert.ok(Date.now() - t0 < 2000, 'gave up at the timeout')
  await assert.rejects(client({ maxBytes: 1000 }).fetchPage(WIKI, 'A/Big'), (e) => e.code === 'too_large' && /\d+ bytes, over the 1000-byte limit/.test(e.message))
  await assert.rejects(client({ maxBytes: 1000 }).fetchPage(WIKI, 'A/Big_chunked'), (e) => e.code === 'too_large', 'without a length header too')
  await assert.rejects(client().fetchPage(WIKI, 'A/Missing'), (e) => e.code === 'http' && e.status === 404 && /404/.test(e.message))
  await assert.rejects(client().fetchPage(WIKI, 'A/Elsewhere'), (e) => e.code === 'bad_response' && /another server/.test(e.message))
  assert.ok(!kiwix.requests.some((u) => u.pathname === '/stolen'))
  // a port nothing listens on: start a server, note its port, close it
  const { createServer } = await import('node:http')
  const s = createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const port = s.address().port
  await new Promise((r) => s.close(r))
  await assert.rejects(createKiwixClient(`http://127.0.0.1:${port}`).listBooks(), (e) => e.code === 'unreachable')
})

test('coords: the newest indexed Wikipedia\'s article for the exact name, read for <span class="geo">', async () => {
  const logs = []
  const c = client({ log: (m) => logs.push(m) })
  assert.deepEqual(await c.coords('Bell Rock'), { title: 'Bell Rock', lat: 34.80029, lon: -111.7646, book: 'Wikipedia & friends' })
  assert.equal(await c.coords('Atlantis'), null)
  assert.equal(await c.coords('Nowhere'), null)
  assert.equal(await c.coords('   '), null)
  const down = createKiwixClient('http://127.0.0.1:9', { timeoutMs: 500, log: (m) => logs.push(m) })
  assert.equal(await down.coords('Bell Rock'), null, 'failures are logged, not thrown')
  assert.ok(logs.some((m) => /no coordinates for "Bell Rock"/.test(m)))
})

test('ground: the library page whose title shares most of the question\'s words, as a cited chunk', async () => {
  const c = client()
  const chunk = await c.ground('How do I purify river water? Is water purification hard?')
  assert.ok(chunk)
  assert.deepEqual(chunk.metadata, {
    article_title: 'Water purification',
    archive_title: 'Water purification — Wikipedia & friends',
    source: `/content/${WIKI}/A/Water_purification`,
    origin: 'library',
  })
  assert.ok(chunk.score > 0.5 && chunk.score <= 0.9)
  assert.match(chunk.text, /^Water purification is the process/)
  const req = kiwix.requests.findLast((u) => u.pathname === '/search')
  assert.equal(req.searchParams.get('pattern'), 'purify river water water purification hard', 'only the content words are searched')
  assert.equal(req.searchParams.get('pageLength'), '5')
  const n = kiwix.requests.length
  assert.equal(await c.ground('Write a short poem about water'), null)
  assert.equal(await c.ground('What is 17 times 23?'), null)
  assert.equal(kiwix.requests.length, n, 'no request for a poem or a sum')
  assert.equal(await c.ground('Why is the sky blue?'), null, 'no hit whose title shares a word')
})
