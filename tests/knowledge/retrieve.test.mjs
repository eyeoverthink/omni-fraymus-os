import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openStore, EmbedderMismatchError } from '../../knowledge/store.mjs'
import {
  createRetriever,
  SEARCH_TIMEOUT_MS,
  WARMUP_CAP_MS,
  SLOW_SEARCH_BACKOFF_MS,
} from '../../knowledge/retrieve.mjs'
import { createEmbedder } from '../../knowledge/embedder.mjs'
import { takeFingerprint } from '../../knowledge/fingerprint.mjs'
import { createIngestor } from '../../knowledge/ingest.mjs'
import { createFakeClock, makeTmpDir, testFingerprint, startFakeEmbedServer } from './helpers/fakes.mjs'

let tmp
let store
before(() => {
  tmp = makeTmpDir()
  store = openStore({ path: join(tmp.dir, 'retrieve.db') })
  store.bindEmbedder(testFingerprint(4))
  store.replaceDocument({ id: 'water', title: 'Water', contentHash: 'w' }, [
    { text: 'Boil water for one minute to purify it.', vector: [1, 0, 0, 0], keywords: ['boil', 'water', 'purify'] },
  ])
  store.replaceDocument({ id: 'fire', title: 'Fire', contentHash: 'f' }, [
    { text: 'A ferro rod throws sparks onto tinder.', vector: [0, 1, 0, 0], keywords: ['ferro', 'rod', 'sparks', 'tinder'] },
  ])
})
after(() => {
  store.close()
  tmp.remove()
})

/** An embedder whose calls take fake time on `clock`. */
function slowEmbedder(clock, { searchMs = 100, warmMs = 0, vector = [1, 0, 0, 0], fail = null } = {}) {
  const calls = { query: [], warm: 0 }
  const e = {
    model: 'fake',
    prefixes: { document: '', query: '' },
    timing: { searchMs, warmMs },
    calls,
    async warm() {
      calls.warm++
      await clock.sleep(e.timing.warmMs)
    },
    async embedQuery(text) {
      calls.query.push(text)
      await clock.sleep(e.timing.searchMs)
      if (fail) throw fail
      return typeof vector === 'function' ? vector(text) : vector
    },
  }
  return e
}

test('Fraymus constants: 8 s search limit, 30 s warm-up cap, 10-minute skip', () => {
  assert.equal(SEARCH_TIMEOUT_MS, 8000)
  assert.equal(WARMUP_CAP_MS, 30_000)
  assert.equal(SLOW_SEARCH_BACKOFF_MS, 600_000)
})

test('a search in time returns documents', async () => {
  const clock = createFakeClock()
  const embedder = slowEmbedder(clock, { searchMs: 7999 })
  const r = createRetriever({ store, embedder, clock, minFinalScore: 0 })
  const out = await clock.run(r.retrieve('how do I purify water'))
  assert.equal(out.source, 'knowledge')
  assert.equal(out.results[0].docId, 'water')
  assert.equal(out.trace.timedOut, false)
  assert.equal(out.trace.searchMs, 7999)
  assert.equal(embedder.calls.warm, 1)
})

test('time limit: a late search is dropped; two in a row start a 10-minute skip; the skip ends', async () => {
  const clock = createFakeClock()
  const embedder = slowEmbedder(clock, { searchMs: 9000 })
  const fallbackCalls = []
  const r = createRetriever({
    store,
    embedder,
    clock,
    minFinalScore: 0,
    fallback: (a) => {
      fallbackCalls.push(a)
      return { text: 'library page', source: 'library' }
    },
  })

  const first = await clock.run(r.retrieve('purify water'))
  assert.equal(first.trace.timedOut, true)
  assert.equal(first.trace.searchMs, 8000)
  assert.equal(first.trace.backoffStarted, false)
  assert.equal(first.source, 'fallback')
  assert.deepEqual(first.results, [{ text: 'library page', source: 'library' }])
  assert.match(fallbackCalls[0].reason, /over 8000 ms/)
  assert.equal(r.state().lateStreak, 1)

  const second = await clock.run(r.retrieve('purify water'))
  assert.equal(second.trace.timedOut, true)
  assert.equal(second.trace.backoffStarted, true)
  const st = r.state()
  assert.equal(st.lateStreak, 0)
  assert.equal(st.skipping, true)
  assert.equal(st.skipUntil, clock.now() + 600_000)

  // during the skip: no warm-up, no embedding, straight to the fallback
  embedder.timing.searchMs = 10
  const queriesBefore = embedder.calls.query.length
  clock.advance(600_000 - 1)
  const third = await clock.run(r.retrieve('purify water'))
  assert.equal(third.trace.skipped, true)
  assert.equal(third.source, 'fallback')
  assert.equal(embedder.calls.query.length, queriesBefore)

  clock.advance(1)
  const fourth = await clock.run(r.retrieve('purify water'))
  assert.equal(fourth.trace.skipped, false)
  assert.equal(fourth.source, 'knowledge')
  assert.equal(fourth.results[0].docId, 'water')
})

test('one search in time resets the late count', async () => {
  const clock = createFakeClock()
  const embedder = slowEmbedder(clock, { searchMs: 9000 })
  const r = createRetriever({ store, embedder, clock, minFinalScore: 0 })
  await clock.run(r.retrieve('water'))
  assert.equal(r.state().lateStreak, 1)
  embedder.timing.searchMs = 50
  await clock.run(r.retrieve('water'))
  assert.equal(r.state().lateStreak, 0)
  embedder.timing.searchMs = 9000
  const late = await clock.run(r.retrieve('water'))
  assert.equal(late.trace.backoffStarted, false, 'late, in time, late is not two in a row')
  assert.equal(r.state().skipping, false)
})

test('warm-up is capped at 30 s and does not count against the 8 s search limit', async () => {
  const clock = createFakeClock()
  const embedder = slowEmbedder(clock, { warmMs: 120_000, searchMs: 7000 })
  const r = createRetriever({ store, embedder, clock, minFinalScore: 0 })
  const out = await clock.run(r.retrieve('water'))
  assert.equal(out.trace.warmMs, 30_000)
  assert.equal(out.trace.timedOut, false)
  assert.equal(out.source, 'knowledge')

  embedder.timing.warmMs = 20_000
  const out2 = await clock.run(r.retrieve('water'))
  assert.equal(out2.trace.warmMs, 20_000)
  assert.equal(out2.trace.searchMs, 7000)
  assert.equal(out2.trace.timedOut, false)
})

test('fallback is called when nothing survives the relevance floor, and not when documents do', async () => {
  const clock = createFakeClock()
  let calls = 0
  const fallback = async ({ question }) => {
    calls++
    return [{ text: `library answer for ${question}`, source: 'kiwix' }]
  }
  // a query vector far from every chunk: nothing above the 0.3 threshold
  const far = createRetriever({ store, embedder: slowEmbedder(clock, { vector: [0, 0, 0, 1] }), clock, fallback })
  const a = await clock.run(far.retrieve('something unrelated'))
  assert.equal(a.source, 'fallback')
  assert.equal(a.trace.reason, 'nothing relevant enough')
  assert.equal(calls, 1)

  // close enough for the threshold but under Fraymus' 0.62 floor
  const weak = createRetriever({ store, embedder: slowEmbedder(clock, { vector: [0.5, 0, 0, 1] }), clock, fallback })
  const b = await clock.run(weak.retrieve('weak match'))
  assert.equal(b.source, 'fallback')
  assert.equal(calls, 2)

  const good = createRetriever({ store, embedder: slowEmbedder(clock), clock, fallback })
  const c = await clock.run(good.retrieve('purify water'))
  assert.equal(c.source, 'knowledge')
  assert.equal(calls, 2)

  // an empty store goes straight to the fallback
  const empty = openStore({ path: join(tmp.dir, 'empty.db') })
  empty.bindEmbedder(testFingerprint(4))
  const e = await clock.run(createRetriever({ store: empty, embedder: slowEmbedder(clock), clock, fallback }).retrieve('water'))
  assert.equal(e.source, 'fallback')
  assert.equal(e.trace.reason, 'empty store')
  empty.close()

  // no fallback: nothing
  const none = await clock.run(createRetriever({ store, embedder: slowEmbedder(clock, { vector: [0, 0, 0, 1] }), clock }).retrieve('x'))
  assert.deepEqual([none.source, none.results], ['none', []])
})

test('query rewrite hook: used when it answers, ignored when it fails or is empty', async () => {
  const clock = createFakeClock()
  const embedder = slowEmbedder(clock, { vector: (t) => (/ferro/.test(t) ? [0, 1, 0, 0] : [1, 0, 0, 0]) })
  const seen = []
  const r = createRetriever({
    store,
    embedder,
    clock,
    minFinalScore: 0,
    rewrite: ({ question, messages }) => {
      seen.push({ question, messages })
      return 'ferro rod sparks'
    },
  })
  const out = await clock.run(r.retrieve('and how do I use it?', { messages: [{ role: 'user', content: 'tell me about ferro rods' }] }))
  assert.equal(out.trace.didRewrite, true)
  assert.equal(out.trace.query, 'ferro rod sparks')
  assert.equal(seen[0].messages.length, 1)
  assert.equal(out.results[0].docId, 'fire')
  // "ferro" is expanded with Fraymus' dictionary before embedding
  assert.equal(embedder.calls.query.at(-1), 'ferro rod sparks ferro rod fire starter')

  const failing = createRetriever({ store, embedder, clock, minFinalScore: 0, rewrite: () => { throw new Error('model down') } })
  const f = await clock.run(failing.retrieve('purify water'))
  assert.equal(f.trace.didRewrite, false)
  assert.equal(f.trace.query, 'purify water')
  assert.equal(f.trace.rewriteError, 'model down')
  const blank = createRetriever({ store, embedder, clock, minFinalScore: 0, rewrite: async () => '  ' })
  assert.equal((await clock.run(blank.retrieve('purify water'))).trace.query, 'purify water')
})

test('a failing search counts as in time, is reported, and falls back', async () => {
  const clock = createFakeClock()
  const r = createRetriever({
    store,
    embedder: slowEmbedder(clock, { fail: new Error('embedder unreachable') }),
    clock,
    fallback: () => ({ text: 'lib' }),
  })
  const out = await clock.run(r.retrieve('water'))
  assert.equal(out.trace.error.message, 'embedder unreachable')
  assert.equal(out.source, 'fallback')
  assert.equal(r.state().lateStreak, 0)
})

test('end to end with the HTTP embedder: a store built by another embedder is refused and reported', async () => {
  const srvA = await startFakeEmbedServer({ dims: 32, seed: 'A' })
  const srvB = await startFakeEmbedServer({ dims: 32, seed: 'B' })
  try {
    const s = openStore({ path: join(tmp.dir, 'e2e.db') })
    const eA = createEmbedder({ baseUrl: srvA.url })
    s.bindEmbedder(await takeFingerprint(eA))
    const ing = createIngestor({ store: s, embedder: eA })
    await ing.ingestText({ docId: 'boil', title: 'Boiling', text: 'Boil water for one minute to make it safe to drink.' })
    await ing.ingestText({ docId: 'fire', title: 'Fire', text: 'Strike a ferro rod to throw sparks into dry tinder.' })
    const r = createRetriever({ store: s, embedder: eA, minFinalScore: 0 })
    const ok = await r.retrieve('boil water safe drink')
    assert.equal(ok.source, 'knowledge')
    assert.equal(ok.results[0].docId, 'boil')

    const eB = createEmbedder({ baseUrl: srvB.url })
    s.bindEmbedder(await takeFingerprint(eB))
    const refused = await createRetriever({ store: s, embedder: eB, minFinalScore: 0, fallback: () => ({ text: 'lib' }) }).retrieve('boil water')
    assert.equal(refused.trace.error.name, new EmbedderMismatchError({ reason: '' }).name)
    assert.equal(refused.source, 'fallback')
    s.close()
  } finally {
    await srvA.close()
    await srvB.close()
  }
})
