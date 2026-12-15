import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { createEmbedder, EmbedError } from '../../knowledge/embedder.mjs'
import { takeFingerprint } from '../../knowledge/fingerprint.mjs'
import { openStore } from '../../knowledge/store.mjs'
import { createIngestor, contentHash } from '../../knowledge/ingest.mjs'
import { startFakeEmbedServer, makeTmpDir } from './helpers/fakes.mjs'

let srv, tmp, store, embedder, ingest
before(async () => {
  srv = await startFakeEmbedServer({ dims: 64 })
  tmp = makeTmpDir()
  store = openStore({ path: join(tmp.dir, 'ingest.db') })
  embedder = createEmbedder({ baseUrl: srv.url, model: 'nomic-embed-text:v1.5' })
  store.bindEmbedder(await takeFingerprint(embedder))
  ingest = createIngestor({ store, embedder })
})
after(async () => {
  store.close()
  await srv.close()
  tmp.remove()
})

const texts = () => store.search(srv.vector('anything'), { scoreThreshold: -1, limit: 100, candidateMultiplier: 1 }).map((r) => r.text)

test('idempotent: the same content again does nothing; changed content replaces the old chunks', async () => {
  const v1 = 'Rotate stored food: first in, first out. '.repeat(100) // 4100 characters → 2 chunks
  srv.requests.length = 0
  const a =await ingest.ingestText({ docId: 'food', title: 'Food rotation', source: 'notes://food', text: v1 })
  assert.deepEqual(a, { docId: 'food', status: 'added', chunks: 2 })
  assert.ok(srv.requests.every((r) => r.body.input.every((s) => s.startsWith('search_document: '))))
  const requestsAfterFirst = srv.requests.length

  const again = await ingest.ingestText({ docId: 'food', title: 'Food rotation', source: 'notes://food', text: v1 })
  assert.deepEqual(again, { docId: 'food', status: 'unchanged', chunks: 2 })
  assert.equal(srv.requests.length, requestsAfterFirst, 'no embedding calls for unchanged content')
  assert.equal(store.count(), 2)

  const v2 = 'Canned food keeps for years in a cool dark place.'
  const b = await ingest.ingestText({ docId: 'food', title: 'Food rotation', source: 'notes://food', text: v2 })
  assert.deepEqual(b, { docId: 'food', status: 'replaced', chunks: 1 })
  assert.equal(store.count(), 1)
  assert.deepEqual(texts(), [v2])
  const doc = store.getDocument('food')
  assert.equal(doc.content_hash, contentHash(v2, 'text'))
  assert.equal(doc.chunk_count, 1)
  assert.equal(doc.source, 'notes://food')

  assert.equal(ingest.remove('food'), 1)
  assert.equal(store.count(), 0)
})

test('a failure while embedding new content leaves the old version in place', async () => {
  await ingest.ingestText({ docId: 'keep', text: 'Old but good content about water filters.' })
  srv.set({ failStatus: 500 })
  try {
    await assert.rejects(ingest.ingestText({ docId: 'keep', text: 'New content that will fail to embed.' }), EmbedError)
  } finally {
    srv.set({ failStatus: null })
  }
  assert.deepEqual(texts(), ['Old but good content about water filters.'])
  ingest.remove('keep')
})

test('files: .md sections, .html extraction, .txt windows; unsupported types refused; re-ingesting a file is a no-op', async () => {
  const md = join(tmp.dir, 'water.md')
  writeFileSync(md, `# Water\n\n## Boiling\n${'Boil water hard for one minute. '.repeat(8)}\n\n## Storing\n${'Store water in clean sealed jugs. '.repeat(8)}\n\n## References\n- a book\n`)
  const r1 = await ingest.ingestFile(md)
  assert.equal(r1.status, 'added')
  assert.equal(r1.docId, `file:${md}`)
  assert.equal(r1.chunks, 2)
  const hits = store.search(await embedder.embedQuery('store water sealed jugs'), { queryText: 'store water sealed jugs', limit: 2 })
  assert.equal(hits[0].section, 'Storing')
  assert.equal(hits[0].title, 'Water')
  assert.equal(hits[0].source, md)
  assert.equal((await ingest.ingestFile(md)).status, 'unchanged')

  const html = join(tmp.dir, 'fire.html')
  writeFileSync(html, '<html><head><title>Fire</title><script>var x = "<p>bad</p>"</script></head><body><nav>menu</nav><p>Use a ferro rod &amp; dry tinder.</p></body></html>')
  const r2 = await ingest.ingestFile(html)
  assert.equal(r2.chunks, 1)
  assert.equal(store.getDocument(r2.docId).title, 'Fire')
  const fire = store.search(await embedder.embedQuery('ferro rod tinder'), { limit: 1 })[0]
  assert.equal(fire.text, 'Use a ferro rod & dry tinder.')

  const txt = join(tmp.dir, 'long.txt')
  writeFileSync(txt, 'x'.repeat(6000))
  const r3 = await ingest.ingestFile(txt, { docId: 'long' })
  assert.equal(r3.chunks, 3) // [0,3000) [2700,5700) [5400,6000)
  assert.equal(store.getDocument('long').title, 'long')

  const pdf = join(tmp.dir, 'a.pdf')
  writeFileSync(pdf, '%PDF')
  await assert.rejects(ingest.ingestFile(pdf), /unsupported file type/)
})

test('batches of 8 and progress reports', async () => {
  const progress = []
  const ing = createIngestor({ store, embedder, onProgress: (p) => progress.push(p) })
  srv.requests.length = 0
  const r = await ing.ingestText({ docId: 'big', text: 'word '.repeat(6000 * 4) }) // 120,000 chars → 45 chunks
  assert.equal(r.chunks, 45)
  assert.equal(srv.requests.length, 6)
  assert.deepEqual(
    progress.map((p) => p.done),
    [8, 16, 24, 32, 40, 45]
  )
  ing.remove('big')
})
