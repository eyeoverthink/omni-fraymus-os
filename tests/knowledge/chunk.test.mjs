import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  splitWindows,
  markdownSections,
  chunkDocument,
  CHUNK_SIZE_CHARS,
  CHUNK_OVERLAP_CHARS,
} from '../../knowledge/chunk.mjs'
import { extractHtml, decodeEntities } from '../../knowledge/html.mjs'
import { extractKeywords, preprocessQuery, truncateToTokenLimit } from '../../knowledge/text.mjs'

test('Fraymus sizes: 3000-character windows overlapping by 300', () => {
  assert.equal(CHUNK_SIZE_CHARS, 3000)
  assert.equal(CHUNK_OVERLAP_CHARS, 300)
  const text = Array.from({ length: 10_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')
  const w = splitWindows(text)
  assert.deepEqual(
    w.map((x) => [x.start, x.end]),
    [
      [0, 3000],
      [2700, 5700],
      [5400, 8400],
      [8100, 10_000],
    ]
  )
  for (let i = 1; i < w.length; i++) assert.equal(w[i - 1].text.slice(-300), w[i].text.slice(0, 300))
  assert.deepEqual(splitWindows('short'), [{ start: 0, end: 5, text: 'short' }])
  assert.deepEqual(splitWindows(''), [])
  assert.throws(() => splitWindows('x', 10, 10), RangeError)
})

test('truncation keeps chunk + prefix under 1600 tokens, at a word boundary', () => {
  const t = 'abcd '.repeat(1000)
  const cut = truncateToTokenLimit(t, 100)
  assert.ok(cut.length <= 200 && cut.length > 160)
  assert.ok(!cut.endsWith('abc'), 'cut at a space')
  assert.equal(truncateToTokenLimit('tiny', 100), 'tiny')
})

test('markdown with real sections is split at ##/###/####; "See also" is dropped; fenced headings are text', () => {
  const body = (w) => `${w} `.repeat(30)
  const md = [
    '# Water Guide',
    'Intro paragraph about water.',
    '## Boiling',
    body('boil'),
    '```',
    '## not a heading',
    '```',
    '### Filtering',
    body('filter'),
    '## See also',
    'links here',
  ].join('\n')
  const s = markdownSections(md)
  assert.equal(s.title, 'Water Guide')
  assert.equal(s.structured, true)
  assert.deepEqual(
    s.sections.map((x) => [x.heading, x.level]),
    [
      ['Introduction', 2],
      ['Boiling', 2],
      ['Filtering', 3],
    ]
  )
  assert.ok(s.sections[1].text.includes('## not a heading'))
})

test('markdown with fewer than two substantial sections stays one block', () => {
  const s = markdownSections('# T\n\n## Short\nonly a little text\n\n## Other\nalso little')
  assert.equal(s.structured, false)
  assert.equal(s.sections.length, 1)
  assert.equal(s.sections[0].heading, 'T')
})

test('chunkDocument: metadata, section headings, keywords with title words first', () => {
  const md = `# Storage\n\n## Rotation basics\n${'rotate cans first in first out. '.repeat(10)}\n\n## Shelf life\n${'canned food lasts years. '.repeat(10)}`
  const chunks = chunkDocument({ docId: 'd1', source: '/kb/storage.md', text: md, format: 'markdown' })
  assert.equal(chunks.length, 2)
  assert.deepEqual(
    chunks.map((c) => [c.index, c.section, c.title, c.source, c.docId]),
    [
      [0, 'Rotation basics', 'Storage', '/kb/storage.md', 'd1'],
      [1, 'Shelf life', 'Storage', '/kb/storage.md', 'd1'],
    ]
  )
  assert.deepEqual(chunks[0].keywords.slice(0, 3), ['storage', 'rotation', 'basics'])
  const long = chunkDocument({ docId: 'd2', text: 'lorem ipsum '.repeat(800) }) // 9599 characters after trim
  assert.equal(long.length, 4)
  assert.ok(long.every((c) => c.text.length <= 3000))
})

test('HTML extractor: removes scripts, nav and reference boxes, splits at h2/h3, decodes entities', () => {
  const para = (w) => `<p>${`${w} `.repeat(30)}</p>`
  const html = `<!doctype html><html><head><title>Tab title</title><style>p{}</style></head><body>
    <nav><a href="/">Home</a> <nav>inner</nav> menu</nav>
    <h1>Water &amp; Safety</h1>
    <script>if (a < b) { alert("x") }</script>
    <p>Lead text &mdash; read this.</p>
    <div class="infobox noprint"><div>Infobox <b>junk</b></div></div>
    <h2>Boiling<span class="mw-editsection">[edit]</span></h2>${para('boil')}
    <h3>Filters</h3>${para('filter')}<table><tr><td>a</td><td>b</td></tr></table>
    <h2>References</h2><p>ref 1</p>
    <footer>footer text</footer></body></html>`
  const out = extractHtml(html)
  assert.equal(out.title, 'Water & Safety')
  assert.equal(extractHtml('<html><head><title>Only &quot;title&quot;</title></head><body><p>x</p></body></html>').title, 'Only "title"')
  assert.equal(out.structured, true)
  assert.deepEqual(
    out.sections.map((s) => s.heading),
    ['Introduction', 'Boiling', 'Filters']
  )
  assert.equal(out.sections[0].text, 'Lead text — read this.')
  assert.ok(out.sections[2].text.includes('a | b'))
  for (const junk of ['alert', 'Home', 'inner', 'menu', 'Infobox', 'footer text', 'ref 1', 'Tab title', '[edit]']) {
    assert.ok(!out.sections.some((s) => s.text.includes(junk)), `removed: ${junk}`)
  }
  assert.equal(decodeEntities('&#65;&#x42;&lt;&unknown;'), 'AB<&unknown;')
})

test('keywords and query expansion', () => {
  assert.deepEqual(extractKeywords('How do I store the water, safely? Water!'), ['store', 'water', 'safely'])
  assert.equal(preprocessQuery('pack my bob'), 'pack my bob bug out bag')
  assert.equal(preprocessQuery('pack my bob', null), 'pack my bob')
})
