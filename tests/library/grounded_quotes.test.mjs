// Ported from Fraymus Ultimate admin/tests/unit/grounded_quotes.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
// Cases are the live answers from fraymus-home on 2026-12-02.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  groundSources,
  longestSharedRun,
  matchSentence,
  namesSomethingElse,
  quoteSpan,
  sentences,
  specificNumbers,
  words,
} from '../../library/index.mjs'

test('words keep decimals and drop thousands separators; sentences split without breaking "7.6"', () => {
  assert.deepEqual(words('Bell Rock is 7.6 km S, about 4,000 mg.'), ['bell', 'rock', 'is', '7.6', 'km', 's', 'about', '4000', 'mg'])
  assert.deepEqual(sentences('It is 7.6 km S of Sedona. Named places nearby: Courthouse Butte (peak, 0.9 km SE).'), [
    'It is 7.6 km S of Sedona.',
    'Named places nearby: Courthouse Butte (peak, 0.9 km SE).',
  ])
  assert.deepEqual(longestSharedRun(['a', 'b', 'c', 'd'], ['x', 'b', 'c', 'd', 'y']), ['b', 'c', 'd'])
})

test('a number is specific when decimal, long, or measured; "24 hours" is not', () => {
  assert.deepEqual([...specificNumbers(words('7.6 km, 15 km, 4000 mg, 24 hours, 2 tablets'))].sort(), ['15 km', '4000', '7.6'])
})

const place = {
  text:
    'Bell Rock is a peak at latitude 34.80029, longitude -111.76460 (offline map arizona.pmtiles). ' +
    'It is 7.6 km S of Sedona (straight-line distance; roads are longer). ' +
    'Named places nearby: Courthouse Butte (peak, 0.9 km SE).',
  metadata: {
    archive_title: 'Bell Rock — offline map (Protomaps © OpenStreetMap contributors)',
    source: 'place:bell rock',
  },
}
const nhs = {
  text:
    'How and when to take paracetamol for adults. The usual dose for adults is one or two 500mg tablets up to ' +
    '4 times in 24 hours. Always leave at least 4 hours between doses. Do not take more than 8 tablets in 24 hours.',
  metadata: {
    archive_title: "How and when to take paracetamol for adults - NHS — NHS' Medicines A to Z",
    source: 'nhs.zim/paracetamol',
  },
}
const src = (d) => ({ title: d.metadata.archive_title, source: d.metadata.source })

test('live: the distance answer quotes the map, with the sentence it took', () => {
  const [s] = groundSources('The straight-line distance from Bell Rock to Sedona is **7.6 km**.', 'How far is Bell Rock from Sedona?', [place], [src(place)])
  assert.equal(s.quoted, true)
  assert.equal(s.quote, 'It is 7.6 km S of Sedona (straight-line distance; roads are longer).')
})

test('live: the dosing answer written from memory does not quote the NHS page, which stays listed', () => {
  const answer =
    'The safe daily dose of paracetamol for an adult is typically **up to 4 grams (4000 mg)** in a 24-hour period. ' +
    'This is usually taken in divided doses, with a maximum of **1 gram (1000 mg)** per dose.'
  const out = groundSources(answer, 'How much paracetamol can an adult safely take in a day?', [nhs], [src(nhs)])
  assert.equal(out.length, 1, 'nothing is hidden')
  assert.equal(out[0].quoted, false)
  assert.equal(out[0].quote, undefined)
})

test('an answer that repeats the page is quoted; the quoted source moves first', () => {
  const answer = 'For adults the usual dose is one or two 500mg tablets up to 4 times in 24 hours, with at least 4 hours between doses.'
  const out = groundSources(answer, 'paracetamol dose?', [place, nhs], [src(place), src(nhs)])
  assert.deepEqual(
    out.map((s) => [s.source, s.quoted]),
    [
      ['nhs.zim/paracetamol', true],
      ['place:bell rock', false],
    ]
  )
  assert.match(out[0].quote, /^The usual dose for adults is one or two 500mg tablets/)
})

test('numbers the question already contained do not count; an empty answer changes nothing', () => {
  const [s] = groundSources('Yes, 7.6 km.', 'Is it 7.6 km from Sedona?', [place], [src(place)])
  assert.equal(s.quoted, false)
  const sources = [src(place)]
  assert.equal(groundSources('', 'q', [place], sources), sources)
})

test('the two rules on their own: a run of 5 words with 3 content words, or a new number with a shared content word', () => {
  const none = new Set()
  // five shared words but only two content words ("usual", "dose"): not a quote
  assert.equal(matchSentence('The usual dose is one or two.', words('so the usual dose is one'), none).grounded, false)
  assert.equal(matchSentence('The usual dose for adults is one or two.', words('the usual dose for adults'), none).grounded, true)
  // a specific number alone is not enough; with a shared content word it is
  assert.equal(matchSentence('The summit stands 1344 metres high.', words('It is 1344.'), none).grounded, false)
  assert.equal(matchSentence('The summit stands 1344 metres high.', words('The summit is 1344.'), none).grounded, true)
  assert.equal(matchSentence('The summit stands 1344 metres high.', words('The summit is 1344.'), new Set(['1344'])).grounded, false)
})

test('live: page furniture before the quoted words is left out', () => {
  const qa =
    "first-aid health injury edited Mar 06 '18 at 05:40 Charlie Brumbaugh 69,741 39 238 451 asked Dec 16 '13 at 03:57 Emi Matro 251 1 2 5 4 Answers4 17 For wounds with heavy bleeding or that are deep, the standard practice is to: Apply direct pressure to the wound."
  const run = words('apply direct pressure to the wound')
  assert.equal(
    quoteSpan(qa, run),
    'For wounds with heavy bleeding or that are deep, the standard practice is to: Apply direct pressure to the wound.'
  )
  const knot = "– Jay Bazuzi Jan 26 '12 at 06:06 3 The rabbit goes through the hole, around the tree, and back down."
  assert.equal(quoteSpan(knot, words('the rabbit goes through the hole')), 'The rabbit goes through the hole, around the tree, and back down.')
  // an ordinary sentence is shown whole
  const plain = 'It has the virtues of being both easy to tie and untie; most notably, it is easy to untie after being subjected to a load.'
  assert.equal(quoteSpan(plain, words('easy to tie and untie')), plain)
})

test('live: a line about a different named function is not the quote', () => {
  const answer =
    '`useEffect` is a React Hook that lets a component synchronize with an external system. It runs after React makes changes to the DOM.'
  assert.equal(namesSomethingElse('useInsertionEffect fires before React makes changes to the DOM.', answer), true)
  assert.equal(namesSomethingElse('useEffect is a React Hook that lets you synchronize a component with an external system.', answer), false)
  assert.equal(namesSomethingElse('Apply direct pressure to the wound.', answer), false)
  const doc = {
    text: 'useInsertionEffect fires before React makes changes to the DOM. useEffect is a React Hook that lets you synchronize a component with an external system.',
    metadata: { source: 'react' },
  }
  const [s] = groundSources(answer, 'What does useEffect do in React?', [doc], [{ title: 'React Docs', source: 'react' }])
  assert.equal(s.quoted, true)
  assert.equal(s.quote, 'useEffect is a React Hook that lets you synchronize a component with an external system.')
})

test('a chunk cut mid-word starts its quote with an ellipsis, without the broken word', () => {
  const doc = {
    text: 'ly enough to stop most minor bleeds, but for larger bleeds, it may be necessary to elevate the wound above the level of the heart.',
    metadata: { source: 'wb' },
  }
  const [s] = groundSources(
    'For larger bleeds it may be necessary to elevate the wound above the level of the heart.',
    'bleeding',
    [doc],
    [{ title: 'Wikibooks', source: 'wb' }]
  )
  assert.equal(s.quoted, true)
  assert.equal(s.quote, '…enough to stop most minor bleeds, but for larger bleeds, it may be necessary to elevate the wound above the level of the heart.')
})

test('a source is matched to its docs by title when it has no source key; long quotes are clipped to 280 characters', () => {
  const long = `The emergency procedure requires steady pressure applied firmly ${'and carefully '.repeat(30)}to the wound.`
  const doc = { text: long, metadata: { archive_title: 'First aid' } }
  const [s] = groundSources('The emergency procedure requires steady pressure applied firmly.', 'what to do', [doc], [{ title: 'First aid' }])
  assert.equal(s.quoted, true)
  assert.equal(s.quote.length, 280)
  assert.ok(s.quote.endsWith('…'))
})
