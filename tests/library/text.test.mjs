// Ported from Fraymus Ultimate admin/tests/unit/library_text.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD),
// plus tests for pageText(), which is new here.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  openingText,
  pageText,
  contentWords,
  titleOverlap,
  pickBest,
  decodeEntities,
  wantsLibraryLookup,
  stem,
} from '../../library/index.mjs'

test('the opening of an article: paragraphs before the first section, without tables, references or maths', () => {
  const html = `<p>Short.</p><table><tr><td><p>Infobox text that is long enough to count as a paragraph here.</p></td></tr></table>
    <p>Paracetamol is a medicine used to treat pain and fever<sup>[1]</sup>. It is typically used for mild to moderate pain.</p>
    <p>Common side effects include nausea, and taking more than the recommended dose can damage the liver &amp; kill.</p>
    <h2>Medical uses</h2><p>This paragraph is after the first section heading and must not be included at all.</p>`
  const t = openingText(html)
  assert.match(t, /^Paracetamol is a medicine used to treat pain and fever\. It is/)
  assert.match(t, /liver & kill\.$/)
  assert.doesNotMatch(t, /Infobox|\[1\]|first section|Short\./)
})

test('a question is reduced to the words that carry its subject', () => {
  assert.deepEqual(contentWords('What should I do right now if someone has a deep cut on the forearm?'), [
    'deep',
    'cut',
    'forearm',
  ])
  assert.deepEqual(contentWords('How much paracetamol can an adult take?'), ['paracetamol', 'adult', 'take'])
  assert.deepEqual(contentWords('what is it?'), [])
  assert.equal(decodeEntities('A &amp; B &#233; &#x41;'), 'A & B é A')
})

test('a page is chosen only when its title shares a subject word; the best overlap wins, ties keep the library order', () => {
  const words = contentWords('how do I purify water from a river?')
  assert.equal(titleOverlap('River water treatment', words), 2)
  assert.equal(titleOverlap('Bleeding time', words), 0)
  const hits = [
    { title: 'Bleeding time' },
    { title: 'Water' },
    { title: 'River water treatment' },
    { title: 'Water (disambiguation)' },
  ]
  assert.equal(pickBest(hits, words)?.h.title, 'River water treatment')
  assert.equal(
    pickBest([{ title: 'Ode to a nightingale' }], contentWords('write me a short poem about cats')),
    null,
    'no shared word, no page'
  )
  assert.equal(pickBest([{ title: 'Cats' }, { title: 'Cat' }], ['cat'])?.h.title, 'Cats', 'stems match; the first of equals wins')
})

test('the stem rule drops one trailing "ies", "es" or "s"', () => {
  assert.equal(stem('cats'), 'cat')
  assert.equal(stem('boxes'), 'box')
  assert.equal(stem('berries'), 'berr')
  assert.equal(stem('berry'), 'berry')
  assert.equal(titleOverlap('Berries', ['berries']), 1)
})

test('requests to make or calculate something get no library page; small numbers are not subject words', () => {
  // seen live in Fraymus on 2026-12-03: these two were given a Hemingway story and a volleyball league as sources
  assert.equal(wantsLibraryLookup('Write a short poem about my cat.'), false)
  assert.equal(wantsLibraryLookup('What is 17 times 23?'), false)
  assert.equal(wantsLibraryLookup('Could you compose a haiku about rain'), false)
  assert.equal(wantsLibraryLookup('what is 15 percent of 80'), false)
  assert.deepEqual(contentWords('What is 17 times 23?'), ['times'])
  assert.equal(titleOverlap("2022–23 Italian Women's Volleyball League", contentWords('What is 17 times 23?')), 0)
  // questions about a subject still look things up, years still count
  assert.equal(wantsLibraryLookup('How do I care for my cat?'), true)
  assert.equal(wantsLibraryLookup('Why did the Roman Empire fall?'), true)
  assert.equal(wantsLibraryLookup('What happened in 1066?'), true)
  assert.deepEqual(contentWords('the 1918 flu'), ['1918', 'flu'])
  assert.equal(wantsLibraryLookup('How do I write a cover letter?'), true)
  assert.equal(wantsLibraryLookup('Who wrote the song Yesterday?'), true)
  assert.equal(wantsLibraryLookup('what is it?'), false)
})

test('page text: scripts, styles and references dropped, blocks on their own lines, table cells separated', () => {
  const html = `<!doctype html><html><head><title>T</title><style>p { color: red }</style></head>
  <body><script>if (a < b) document.write("<p>no</p>")</script><!-- a comment -->
  <h1>Heading &amp; more</h1><p>First   paragraph<sup>[2]</sup> with <b>bold</b>.</p><div>Second<br>line</div>
  <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table><ul><li>one</li><li>two</li></ul>
  <svg><text>svg text</text><svg><text>nested</text></svg></svg><p>After svg</p></body></html>`
  const t = pageText(html)
  assert.equal(t, 'Heading & more\nFirst paragraph with bold.\nSecond\nline\nA | B\n1 | 2\none\ntwo\nAfter svg')
  assert.doesNotMatch(t, /color|document|comment|\[2\]|svg text|nested|no<\/p>/)
  assert.equal(pageText('plain a < b text'), 'plain a < b text')
  assert.equal(pageText(''), '')
})
