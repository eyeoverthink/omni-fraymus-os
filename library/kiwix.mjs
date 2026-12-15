// Adapted from Fraymus Ultimate admin/app/services/library_search_service.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// A client for a kiwix-serve instance: the book catalog, full-text search, title suggestions, pages, and the two
// answers Fraymus builds on them (a place's coordinates from its encyclopedia article, and the best library page for
// a question as a cited chunk). Only GET requests, only to the base URL it is given. Every request has a timeout and
// a size cap, and fails with a KiwixError that says which.

import { parseXml, childrenNamed, childText, descendants } from './xml.mjs'
import { decodeEntities, openingText, pageText, contentWords, pickBest, wantsLibraryLookup } from './text.mjs'
import { normName } from './places.mjs'

// 10 s: one lookup is well under a second on a quiet machine, but Fraymus saw it at over 4 s while a knowledge-base
// search was still loading the disk
const TIMEOUT_MS = 10_000
const MAX_BYTES = 8 * 1024 * 1024
const CATALOG_TTL_MS = 10 * 60_000
const PAGE_CHARS = 2500
// a book name is one path segment; anything with a slash or backslash could walk elsewhere on the server
const SAFE_SEGMENT = /^[^/\\]+$/

/** A failed kiwix request. `code` is one of: timeout, unreachable, http, too_large, bad_response, bad_input. */
export class KiwixError extends Error {
  constructor(code, message, { status, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'KiwixError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

/** Read a response body as text, refusing more than `max` bytes (checked on the header and while streaming). */
async function readCapped(res, max, what) {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {})
    throw new KiwixError('too_large', `${what} is ${declared} bytes, over the ${max}-byte limit`)
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new KiwixError('too_large', `${what} is over the ${max}-byte limit`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Path segments of an article path, or null when one would leave the book ("..", ".", or an empty middle part). */
function safeSegments(path) {
  const segs = String(path).replace(/^\/+/, '').split('/')
  if (!segs.length || segs.some((s, i) => s === '.' || s === '..' || (!s && i !== segs.length - 1))) return null
  return segs
}

/**
 * @typedef {object} Book
 * @property {string} name        the book's catalog name (OPDS <name>), e.g. "wikipedia_en_all"
 * @property {string} path        the book's content path segment, e.g. "wikipedia_en_all_maxi_2024-01"; this is what
 *                                search(), suggest() and fetchPage() take as `book`
 * @property {string} pathPrefix  "/content/<path>"
 * @property {string} title
 * @property {string} language    ISO 639-3 code(s) as kiwix lists them, e.g. "eng"
 * @property {number} articleCount
 * @property {boolean} fullText   whether the book has a full-text index (tag "_ftindex:yes")
 * @property {string} updated
 * @property {string} id          the OPDS entry id (urn:uuid:…)
 */

/**
 * @typedef {object} SearchHit
 * @property {string} book     content path segment of the book the hit is in
 * @property {string} title
 * @property {string} path     the article path inside the book, decoded (Fraymus called this `key`)
 * @property {string} snippet  the search result excerpt as plain text ('' when the server gave none)
 */

/**
 * @typedef {object} RetrievedChunk  the cited chunk shape Fraymus hands to its chat pipeline
 * @property {string} text
 * @property {number} score
 * @property {{ article_title: string, archive_title: string, source: string, origin: 'library' | 'places' }} metadata
 */

/**
 * A client for one kiwix-serve.
 * @param {string} baseUrl  e.g. "http://127.0.0.1:8080" (a path such as "/kiwix" for --urlRootLocation is kept)
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number, catalogTtlMs?: number,
 *           log?: (msg: string) => void }} [options]
 */
export function createKiwixClient(baseUrl, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = TIMEOUT_MS,
    maxBytes = MAX_BYTES,
    catalogTtlMs = CATALOG_TTL_MS,
    log = () => {},
  } = options
  let base
  try {
    base = new URL(String(baseUrl))
  } catch {
    throw new KiwixError('bad_input', `not a URL: ${baseUrl}`)
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new KiwixError('bad_input', `kiwix-serve must be http or https, not ${base.protocol}`)
  const root = base.href.replace(/[?#].*$/, '').replace(/\/+$/, '')
  // links kiwix returns start with its own root location ("/kiwix/content/…"); strip it to compare
  const rootPath = new URL(root + '/').pathname.replace(/\/+$/, '')

  let catalog = null
  let catalogAt = 0

  // kiwix-serve redirects old-style and redirect-entry paths; follow those, but only within the same server
  async function fetchSameOrigin(url, signal) {
    let current = url
    for (let hop = 0; hop <= 5; hop++) {
      const res = await fetchImpl(current, { signal, redirect: 'manual' })
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
      if (!location) return res
      await res.body?.cancel().catch(() => {})
      const next = new URL(location, current)
      if (next.origin !== base.origin)
        throw new KiwixError('bad_response', `the library redirected to another server (${next.origin}); not followed`)
      current = next.href
    }
    throw new KiwixError('bad_response', 'the library redirected more than 5 times')
  }

  async function get(path, what = path) {
    let res
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      res = await fetchSameOrigin(`${root}${path}`, signal)
    } catch (error) {
      if (error instanceof KiwixError) throw error
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        throw new KiwixError('timeout', `the library did not answer ${what} within ${timeoutMs} ms`, { cause: error })
      throw new KiwixError('unreachable', `the library (kiwix-serve at ${root}) is not reachable: ${error?.message || error}`, {
        cause: error,
      })
    }
    let body
    try {
      body = await readCapped(res, maxBytes, what)
    } catch (error) {
      if (error instanceof KiwixError) throw error
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        throw new KiwixError('timeout', `the library did not finish ${what} within ${timeoutMs} ms`, { cause: error })
      throw new KiwixError('unreachable', `reading ${what} failed: ${error?.message || error}`, { cause: error })
    }
    if (!res.ok) throw new KiwixError('http', `library answered ${res.status} for ${what}`, { status: res.status })
    return body
  }

  /** "/content/<book>/<path>" (with or without kiwix's root location) as {book, path}, or null. */
  function contentLink(link) {
    let p = decodeEntities(String(link || '').trim())
    try {
      p = new URL(p, root + '/').pathname
    } catch {
      return null
    }
    if (rootPath && p.startsWith(rootPath + '/')) p = p.slice(rootPath.length)
    const m = p.match(/^\/content\/([^/]+)\/(.+)$/)
    if (!m) return null
    try {
      return { book: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]) }
    } catch {
      return null
    }
  }

  /**
   * The books the server holds, from its OPDS catalog (/catalog/v2/entries). Kept for `catalogTtlMs`.
   * @param {{ fresh?: boolean }} [opts]  fresh: ignore the cached copy
   * @returns {Promise<Book[]>}
   */
  async function listBooks({ fresh = false } = {}) {
    if (!fresh && catalog && Date.now() - catalogAt < catalogTtlMs) return catalog
    const body = await get('/catalog/v2/entries?count=500', 'the catalog')
    let feed
    try {
      feed = parseXml(body)
    } catch (error) {
      throw new KiwixError('bad_response', `the catalog is not readable XML: ${error.message}`)
    }
    if (feed.name !== 'feed') throw new KiwixError('bad_response', `the catalog is a <${feed.name}>, not an Atom <feed>`)
    const books = []
    for (const e of childrenNamed(feed, 'entry')) {
      // the content link is the HTML one; the book's path segment comes from it
      const html = childrenNamed(e, 'link').find(
        (l) => (l.attrs.type || '').startsWith('text/html') && /\/content\//.test(l.attrs.href || '')
      )
      const href = html?.attrs.href || ''
      const pm = href.match(/\/content\/([^/?#]+)/)
      let path = ''
      try {
        path = pm ? decodeURIComponent(pm[1]) : ''
      } catch {
        path = ''
      }
      if (!path || !SAFE_SEGMENT.test(path) || path === '.' || path === '..') continue
      const count = Number.parseInt(childText(e, 'articleCount'), 10)
      books.push({
        name: childText(e, 'name') || path,
        path,
        pathPrefix: `/content/${path}`,
        title: decodeEntities(childText(e, 'title')),
        language: childText(e, 'language'),
        articleCount: Number.isFinite(count) ? count : 0,
        fullText: /(^|;)_ftindex:yes(;|$)/.test(childText(e, 'tags')),
        updated: childText(e, 'updated'),
        id: childText(e, 'id'),
      })
    }
    catalog = books
    catalogAt = Date.now()
    return books
  }

  /**
   * Full-text search. Without `books`, searches every indexed book of the library's main language (kiwix-serve
   * refuses to search books of mixed languages at once). Asks for the RSS form (`format=xml`) and falls back to
   * reading the HTML result page from servers that do not offer it.
   * @param {string} query  sent as written; see ground() for how Fraymus reduces a question first
   * @param {{ books?: string[], limit?: number }} [opts]  books: content path segments; limit: 1..100, default 5
   * @returns {Promise<SearchHit[]>}
   */
  async function search(query, { books, limit = 5 } = {}) {
    const pattern = String(query ?? '').trim()
    if (!pattern) return []
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 5))
    let names
    if (books?.length) {
      names = books.map(String)
      const bad = names.find((b) => !SAFE_SEGMENT.test(b) || b === '.' || b === '..')
      if (bad !== undefined) throw new KiwixError('bad_input', `not a book name: ${bad}`)
    } else {
      const indexed = (await listBooks()).filter((b) => b.fullText)
      if (!indexed.length) return []
      const count = {}
      for (const b of indexed) count[b.language] = (count[b.language] || 0) + 1
      const lang = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0]
      names = indexed.filter((b) => b.language === lang).map((b) => b.path)
    }
    const qs = `${names.map((c) => `books.name=${encodeURIComponent(c)}`).join('&')}&pattern=${encodeURIComponent(pattern)}&pageLength=${n}`
    const body = await get(`/search?${qs}&format=xml`, 'the search')
    let raw = null
    if (/^\s*(<\?xml[^>]*>\s*)?<rss\b/i.test(body)) {
      try {
        const rss = parseXml(body)
        raw = descendants(rss, 'item').map((it) => ({
          title: childText(it, 'title'),
          link: childText(it, 'link'),
          snippet: pageText(childText(it, 'description')),
        }))
      } catch (error) {
        throw new KiwixError('bad_response', `the search results are not readable XML: ${error.message}`)
      }
    } else {
      raw = htmlResults(body)
    }
    const wanted = new Set(names)
    const hits = []
    for (const r of raw) {
      const p = contentLink(r.link)
      if (!p || !wanted.has(p.book)) continue
      hits.push({ book: p.book, title: decodeEntities(r.title).trim(), path: p.path, snippet: r.snippet })
      if (hits.length >= n) break
    }
    return hits
  }

  /**
   * Title suggestions inside one book (kiwix-serve /suggest), so redirects and spelling variants resolve.
   * @param {string} query
   * @param {string} book   content path segment
   * @param {{ count?: number }} [opts]
   * @returns {Promise<{ title: string, path: string | null, kind: string }[]>}  kind "path" is an article; kind
   *          "pattern" is kiwix's offer to run a full-text search instead (path null)
   */
  async function suggest(query, book, { count = 10 } = {}) {
    const term = String(query ?? '').trim()
    if (!term) return []
    if (!SAFE_SEGMENT.test(String(book)) || book === '.' || book === '..')
      throw new KiwixError('bad_input', `not a book name: ${book}`)
    const n = Math.max(1, Math.min(50, Math.floor(Number(count)) || 10))
    const body = await get(
      `/suggest?content=${encodeURIComponent(book)}&term=${encodeURIComponent(term)}&count=${n}`,
      'the suggestions'
    )
    let list
    try {
      list = JSON.parse(body)
    } catch {
      throw new KiwixError('bad_response', 'the suggestions are not JSON')
    }
    if (!Array.isArray(list)) throw new KiwixError('bad_response', 'the suggestions are not a list')
    return list
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        title: decodeEntities(String(x.value ?? x.label ?? '')).trim(),
        path: typeof x.path === 'string' && x.path ? x.path : null,
        kind: String(x.kind || (x.path ? 'path' : 'pattern')),
      }))
  }

  /**
   * One page of a book.
   * @param {string} book  content path segment
   * @param {string} path  article path inside the book (as search() and suggest() return it)
   * @returns {Promise<{ book: string, path: string, title: string, html: string, text: string, opening: string }>}
   *          text: the whole page's readable text; opening: the paragraphs before the first section (Fraymus'
   *          openingText, what ground() cites)
   */
  async function fetchPage(book, path) {
    if (!SAFE_SEGMENT.test(String(book)) || book === '.' || book === '..')
      throw new KiwixError('bad_input', `not a book name: ${book}`)
    const segs = safeSegments(path)
    if (!segs) throw new KiwixError('bad_input', `not a safe article path: ${path}`)
    const html = await get(`/content/${encodeURIComponent(book)}/${segs.map(encodeURIComponent).join('/')}`, 'the page')
    const t = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)
    const title = t ? decodeEntities(t[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : ''
    return { book, path: segs.join('/'), title, html, text: pageText(html), opening: openingText(html) }
  }

  /**
   * Coordinates of a place from its article in the library's newest indexed Wikipedia: the suggestion whose title
   * is the name (so redirects resolve), read for its `<span class="geo">lat; lon</span>`. Null when none, or when
   * anything fails (logged).
   * @param {string} name
   * @returns {Promise<{ title: string, lat: number, lon: number, book: string } | null>}  book is the book's title
   */
  async function coords(name) {
    try {
      const wanted = normName(name)
      if (!wanted) return null
      const wiki = (await listBooks())
        .filter((b) => /wikipedia/i.test(b.path) && b.fullText)
        .sort((a, b) => b.updated.localeCompare(a.updated))[0]
      if (!wiki) return null
      const list = await suggest(name, wiki.path, { count: 10 })
      const hit = list.find((x) => x.kind === 'path' && x.path && normName(x.title) === wanted)
      if (!hit) return null
      const page = await fetchPage(wiki.path, hit.path)
      const m = page.html.match(/<span class="geo"[^>]*>\s*(-?\d+(?:\.\d+)?)\s*;\s*(-?\d+(?:\.\d+)?)\s*<\/span>/)
      if (!m) return null
      const lat = Number(m[1])
      const lon = Number(m[2])
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
      return { title: hit.title || name, lat, lon, book: wiki.title }
    } catch (error) {
      log(`[library] no coordinates for "${name}": ${error?.message || error}`)
      return null
    }
  }

  /**
   * The best library page for a question as a cited chunk, or null. Skips requests to make or calculate something
   * (wantsLibraryLookup); searches the question's content words; among the first five hits takes the one whose title
   * holds the most of those words (at least one); cites the page's opening (cut at a sentence end near 2500
   * characters). Null on any failure (logged).
   * @param {string} question
   * @returns {Promise<RetrievedChunk | null>}
   */
  async function ground(question) {
    try {
      if (!wantsLibraryLookup(question)) return null
      const words = contentWords(question)
      const hits = await search(words.join(' '), { limit: 5 })
      const best = pickBest(hits, words)
      if (!best) return null
      const page = await fetchPage(best.h.book, best.h.path)
      let text = page.opening
      if (text.length < 80) return null
      if (text.length > PAGE_CHARS) text = text.slice(0, text.lastIndexOf('. ', PAGE_CHARS) + 1 || PAGE_CHARS)
      const book = (await listBooks()).find((b) => b.path === best.h.book)
      return {
        text,
        score: Math.min(0.9, 0.5 + 0.1 * best.o),
        metadata: {
          article_title: best.h.title,
          // citations show archive_title first: name the page, then the book it is in
          archive_title: `${best.h.title} — ${book?.title || best.h.book}`,
          source: `/content/${best.h.book}/${best.h.path}`,
          origin: 'library',
        },
      }
    } catch (error) {
      log(`[library] no library answer: ${error?.message || error}`)
      return null
    }
  }

  return { baseUrl: root, listBooks, search, suggest, fetchPage, coords, ground }
}

/**
 * Results from kiwix-serve's HTML search page (servers without `format=xml`): each result is an <a> to a
 * "/content/…" page inside <div class="results">, followed by an optional <cite> excerpt. Pure.
 * @param {string} html
 * @returns {{ title: string, link: string, snippet: string }[]}
 */
export function htmlResults(html) {
  const src = String(html)
  const start = src.search(/<div[^>]*class="[^"]*\bresults\b[^"]*"/i)
  const body = start >= 0 ? src.slice(start) : src
  const out = []
  const re = /<a\b[^>]*\bhref\s*=\s*"([^"]*\/content\/[^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a\b[^>]*\bhref\s*=\s*"[^"]*\/content\/|$)/gi
  let m
  while ((m = re.exec(body))) {
    const cite = m[3].match(/<cite\b[^>]*>([\s\S]*?)<\/cite>/i)
    out.push({
      title: m[2].replace(/<[^>]*>/g, ''),
      link: m[1],
      snippet: cite ? pageText(cite[1]) : '',
    })
  }
  return out
}
