// Test helper: a small stand-in for kiwix-serve on 127.0.0.1 (port 0), answering the routes the library client uses
// with the shapes kiwix-serve 3.x gives: the OPDS v2 catalog (Atom), RSS search results (format=xml) or the HTML
// result page, JSON suggestions, and content pages. It also serves an optional "/kiwix" root location.

import { createServer } from 'node:http'

export const WIKI = 'wikipedia_en_all_maxi_2024-01'
export const MED = 'mdwiki_en_all_2024-02'
export const FR = 'wikipedia_fr_all_2023-11'
export const NOINDEX = 'gutenberg_en_all_2023-08'

const entry = ({ id, name, path, title, lang, tags, count, updated }) => `
  <entry>
    <id>urn:uuid:${id}</id>
    <title>${title}</title>
    <updated>${updated}</updated>
    <summary>A book</summary>
    <language>${lang}</language>
    <name>${name}</name>
    <flavour>maxi</flavour>
    <category>wikipedia</category>
    <tags>${tags}</tags>
    <articleCount>${count}</articleCount>
    <mediaCount>12</mediaCount>
    <author><name>Wikipedia</name></author>
    <link rel="http://opds-spec.org/image/thumbnail" href="/catalog/v2/illustration/${id}/?size=48" type="image/png;width=48;height=48;scale=1"/>
    <link type="text/html" href="${path}" />
    <link rel="http://opds-spec.org/acquisition/open-access" type="application/x-zim" href="https://download.example/${name}.zim" length="1000" />
  </entry>`

export function catalogXml(prefix = '') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="https://specs.opds.io/opds-1.2">
  <id>urn:uuid:catalog</id>
  <title>All entries</title>
  <updated>2024-03-01T00:00:00Z</updated>
  <totalResults>5</totalResults>
  ${entry({ id: '1', name: 'wikipedia_en_all', path: `${prefix}/content/${WIKI}`, title: 'Wikipedia &amp; friends', lang: 'eng', tags: 'wikipedia;_category:wikipedia;_pictures:yes;_ftindex:yes', count: 6789012, updated: '2024-01-15T00:00:00Z' })}
  ${entry({ id: '2', name: 'mdwiki_en_all', path: `${prefix}/content/${MED}`, title: 'MDWiki', lang: 'eng', tags: '_ftindex:yes;_pictures:no', count: 2000, updated: '2024-02-01T00:00:00Z' })}
  ${entry({ id: '3', name: 'wikipedia_fr_all', path: `${prefix}/content/${FR}`, title: 'Wikipédia', lang: 'fra', tags: '_ftindex:yes', count: 2500000, updated: '2023-11-01T00:00:00Z' })}
  ${entry({ id: '4', name: 'gutenberg_en_all', path: `${prefix}/content/${NOINDEX}`, title: 'Project Gutenberg', lang: 'eng', tags: '_ftindex:no', count: 60000, updated: '2023-08-01T00:00:00Z' })}
  ${entry({ id: '5', name: 'evil', path: `${prefix}/content/%2E%2E`, title: 'Dot dot', lang: 'eng', tags: '_ftindex:yes', count: 1, updated: '2024-01-01T00:00:00Z' })}
</feed>`
}

export const ARTICLES = {
  [`${WIKI}/A/Water_purification`]: {
    title: 'Water purification',
    html: `<!DOCTYPE html><html><head><title>Water purification</title><style>p{color:red}</style><script>var x = "<p>not text</p>";</script></head>
<body><h1>Water purification</h1>
<table class="infobox"><tr><td><p>Infobox text long enough to count as a paragraph if it were not in a table.</p></td></tr></table>
<p>Water purification is the process of removing undesirable chemicals, biological contaminants and suspended solids from water<sup>[1]</sup>. The goal is to produce water fit for specific purposes.</p>
<p>Boiling water for one minute kills most pathogens &amp; is the simplest way to make river water safe to drink.</p>
<h2>Methods</h2><p>Later section text that the opening must not include.</p>
<ul><li>Boiling</li><li>Filtration</li></ul>
<table><tr><th>Method</th><th>Time</th></tr><tr><td>Boil</td><td>1 min</td></tr></table>
</body></html>`,
  },
  [`${WIKI}/A/Bell_Rock`]: {
    title: 'Bell Rock (Arizona)',
    html: `<html><head><title>Bell Rock (Arizona)</title></head><body><p>Bell Rock is a butte north of the Village of Oak Creek, Arizona, south of Sedona.</p>
<span class="geo-default"><span class="geo-dec">34.800°N 111.765°W</span><span class="geo">34.80029; -111.76460</span></span></body></html>`,
  },
  [`${WIKI}/A/Atlantis`]: {
    title: 'Atlantis',
    html: '<html><head><title>Atlantis</title></head><body><p>Atlantis is a fictional island in Plato\'s works, with no coordinates at all here.</p></body></html>',
  },
  [`${WIKI}/A/Café du Monde`]: {
    title: 'Café du Monde',
    html: '<html><head><title>Caf&#233; du Monde</title></head><body><p>A coffee shop in New Orleans.</p></body></html>',
  },
}

/** RSS search results, as kiwix-serve gives them for format=xml. */
function rss(prefix, hits, pattern) {
  const items = hits
    .map(
      (h) => `
    <item>
      <title>${h.title}</title>
      <link>${prefix}/content/${h.book}/${h.path.split('/').map(encodeURIComponent).join('/')}</link>
      <description>...the &lt;b&gt;${pattern}&lt;/b&gt; ${h.snippet}...</description>
      <book><title>Wikipedia</title></book>
      <wordCount>1234</wordCount>
    </item>`
    )
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Search: ${pattern}</title>
    <opensearch:totalResults>${hits.length}</opensearch:totalResults>
    ${items}
  </channel>
</rss>`
}

/** The HTML result page older kiwix-serve versions return. */
function htmlPage(prefix, hits) {
  const lis = hits
    .map(
      (h) => `<li><a href="${prefix}/content/${h.book}/${h.path.split('/').map(encodeURIComponent).join('/')}">${h.title}</a>
        <cite>...${h.snippet}...</cite><div class="book-title">from Wikipedia</div><div class="informations">1234 words</div></li>`
    )
    .join('\n')
  return `<html><head><title>Search</title></head><body><div class="header"><a href="${prefix}/content/${WIKI}/A/Header_link">home</a></div>
<div class="results"><ul>${lis}</ul></div></body></html>`
}

const HITS = [
  { book: WIKI, title: 'Bleeding time', path: 'A/Bleeding_time', snippet: 'unrelated' },
  { book: WIKI, title: 'Water', path: 'A/Water', snippet: 'water is' },
  { book: WIKI, title: 'Water purification', path: 'A/Water_purification', snippet: 'boiling river water' },
  { book: 'some_other_book', title: 'Water purification (other book)', path: 'A/X', snippet: 'not asked for' },
  { book: WIKI, title: 'Café du Monde', path: 'A/Café du Monde', snippet: 'coffee' },
]

/**
 * Start the fixture server.
 * @param {{ searchMode?: 'rss' | 'html' }} [opts]
 * @returns {Promise<{ url: string, requests: URL[], close: () => Promise<void>, setSearchMode: (m: string) => void }>}
 */
export async function startKiwix({ searchMode = 'rss' } = {}) {
  const requests = []
  let mode = searchMode
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    requests.push(u)
    let path = u.pathname
    let prefix = ''
    if (path.startsWith('/kiwix/')) {
      prefix = '/kiwix'
      path = path.slice(prefix.length)
    }
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, { 'content-type': type, ...headers })
      res.end(body)
    }
    if (path === '/catalog/v2/entries') return send(200, 'application/atom+xml', catalogXml(prefix))
    if (path === '/search') {
      const pattern = u.searchParams.get('pattern') || ''
      const books = u.searchParams.getAll('books.name')
      const n = Number(u.searchParams.get('pageLength') || 25)
      const langs = new Set(books.map((b) => (b === FR ? 'fra' : 'eng')))
      if (langs.size > 1) return send(400, 'text/html', '<p>Mixed languages</p>')
      const hits = HITS.filter((h) => books.includes(h.book) || h.book === 'some_other_book').slice(0, n + 1)
      if (mode === 'rss' && u.searchParams.get('format') === 'xml') return send(200, 'application/rss+xml', rss(prefix, hits, pattern))
      return send(200, 'text/html', htmlPage(prefix, hits))
    }
    if (path === '/suggest') {
      const term = (u.searchParams.get('term') || '').toLowerCase()
      const list = []
      if (term === 'bell rock') {
        list.push({ value: 'Bell Rock Lighthouse', label: 'Bell Rock Lighthouse', kind: 'path', path: 'A/Bell_Rock_Lighthouse' })
        list.push({ value: 'Bell Rock', label: 'Bell <b>Rock</b>', kind: 'path', path: 'A/Bell_Rock' })
      }
      if (term === 'atlantis') list.push({ value: 'Atlantis', label: 'Atlantis', kind: 'path', path: 'A/Atlantis' })
      list.push({ value: `${term} `, label: `containing '${term}'...`, kind: 'pattern' })
      return send(200, 'application/json', JSON.stringify(list))
    }
    if (path.startsWith('/content/')) {
      const key = decodeURIComponent(path.slice('/content/'.length))
      if (key === `${WIKI}/A/Slow`) {
        setTimeout(() => send(200, 'text/html', '<p>late</p>'), 3000).unref()
        return
      }
      if (key === `${WIKI}/A/Big`) {
        const body = `<p>${'x'.repeat(5000)}</p>`
        return send(200, 'text/html', body, { 'content-length': Buffer.byteLength(body) })
      }
      if (key === `${WIKI}/A/Big_chunked`) {
        res.writeHead(200, { 'content-type': 'text/html' })
        for (let i = 0; i < 10; i++) res.write('y'.repeat(600))
        return res.end()
      }
      if (key === `${WIKI}/A/Old_name`)
        return send(302, 'text/html', '', { location: `${prefix}/content/${WIKI}/A/Water_purification` })
      if (key === `${WIKI}/A/Elsewhere`) return send(302, 'text/html', '', { location: 'http://example.invalid/stolen' })
      const a = ARTICLES[key]
      if (a) return send(200, 'text/html; charset=utf-8', a.html)
      return send(404, 'text/html', '<p>Not found</p>')
    }
    send(404, 'text/plain', 'no route')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setSearchMode: (m) => {
      mode = m
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
