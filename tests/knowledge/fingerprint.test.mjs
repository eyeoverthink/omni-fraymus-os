import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createEmbedder } from '../../knowledge/embedder.mjs'
import { takeFingerprint, compare, cosine, PROBE_TEXT, SAME_OUTPUT } from '../../knowledge/fingerprint.mjs'
import { openStore, EmbedderMismatchError } from '../../knowledge/store.mjs'
import { createIngestor } from '../../knowledge/ingest.mjs'
import { startFakeEmbedServer, makeTmpDir } from './helpers/fakes.mjs'

let original, rebuilt, other, tmp
before(async () => {
  original = await startFakeEmbedServer({ dims: 64, seed: 'A' })
  rebuilt = await startFakeEmbedServer({ dims: 64, seed: 'A', noise: 1e-4 }) // same model, tiny numeric drift
  other = await startFakeEmbedServer({ dims: 64, seed: 'B' }) // same name, different weights
  tmp = makeTmpDir()
})
after(async () => {
  await Promise.all([original.close(), rebuilt.close(), other.close()])
  tmp.remove()
})

const embedderOn = (srv) => createEmbedder({ baseUrl: srv.url, model: 'nomic-embed-text:v1.5' })

test('fingerprint: probe sentence embedded without prefix; same / different by output', async () => {
  original.requests.length = 0
  const a = await takeFingerprint(embedderOn(original))
  assert.equal(original.requests[0].body.input[0], PROBE_TEXT, 'the probe is sent raw')
  assert.equal(a.model, 'nomic-embed-text:v1.5')
  assert.equal(a.dims, 64)
  assert.match(a.hash, /^[0-9a-f]{64}$/)
  assert.equal(a.vector.length, 64)

  const again = await takeFingerprint(embedderOn(original))
  assert.deepEqual(compare(a, again), { status: 'same', by: 'hash', cosine: 1, reason: 'identical output for the probe sentence' })

  const drift = await takeFingerprint(embedderOn(rebuilt))
  assert.notEqual(drift.hash, a.hash)
  const c1 = compare(a, drift)
  assert.equal(c1.status, 'same')
  assert.equal(c1.by, 'output')
  assert.ok(c1.cosine >= SAME_OUTPUT && c1.cosine < 1)

  const diff = await takeFingerprint(embedderOn(other))
  const c2 = compare(a, diff)
  assert.equal(c2.status, 'different')
  assert.ok(c2.cosine < SAME_OUTPUT)
  assert.equal(cosine(a.vector, diff.vector), c2.cosine)

  const wider = { ...a, dims: 128, vector: [...a.vector, ...a.vector], hash: 'x' }
  assert.equal(compare(a, wider).by, 'dims')
})

test('a store refuses another embedder until the owner confirms it, or re-indexes', async () => {
  const path = join(tmp.dir, 'fp.db')
  const store = openStore({ path })
  const eA = embedderOn(original)
  assert.equal(store.bindEmbedder(await takeFingerprint(eA)).status, 'new')
  const ingest = createIngestor({ store, embedder: eA })
  await ingest.ingestText({ docId: 'w', title: 'Water', text: 'Boil water for one minute to make it safe.' })
  assert.equal(store.count(), 1)

  // a rebuilt copy of the same model is accepted without asking
  assert.equal(store.bindEmbedder(await takeFingerprint(embedderOn(rebuilt))).status, 'same')

  // a different model is refused for insert and search
  const eB = embedderOn(other)
  const cmp = store.bindEmbedder(await takeFingerprint(eB))
  assert.equal(cmp.status, 'different')
  await assert.rejects(createIngestor({ store, embedder: eB }).ingestText({ docId: 'x', text: 'more text' }), EmbedderMismatchError)
  assert.throws(() => store.search(new Array(64).fill(0.1)), EmbedderMismatchError)
  assert.equal(store.count(), 1, 'nothing was written')

  // the owner confirms: the store accepts B from now on
  store.confirmEmbedder()
  assert.equal(store.search(new Array(64).fill(0.1), { scoreThreshold: -1 }).length, 1)
  assert.equal(store.embedderStatus().stored.hash, (await takeFingerprint(eB)).hash)
  // and the old embedder is now the different one
  assert.equal(store.bindEmbedder(await takeFingerprint(eA)).status, 'different')

  // re-index for A: everything is removed, then ingested again
  store.resetForEmbedder()
  assert.equal(store.count(), 0)
  const r = await createIngestor({ store, embedder: eA }).ingestText({ docId: 'w', text: 'Boil water for one minute.' })
  assert.equal(r.status, 'added')
  store.close()
})
