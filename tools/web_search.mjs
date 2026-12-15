// Adapted from Fraymus Ultimate admin/app/utils/agent_tools/web_search.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
/**
 * web_search: a client for a self-hosted SearXNG (GET /search?q=...&format=json).
 *
 * SearXNG runs in its own container on the private network. With no internet, SearXNG still answers but every
 * engine fails: that is reported as "offline". A SearXNG that is down or unreachable is "unavailable". Neither throws.
 * Results: at most 6, snippets at most 500 characters, repeats of the same page and non-web URLs dropped.
 * This module never decides approvals.
 */

export const DEFAULT_SEARXNG_URL = 'http://searxng:8080'
export const MAX_RESULTS = 6
export const MAX_SNIPPET = 500
export const MAX_TITLE = 200
export const MAX_QUERY = 500
export const DEFAULT_TIMEOUT_MS = 12_000
export const SEARCH_CATEGORIES = Object.freeze(['general', 'news', 'it', 'science'])
export const TIME_RANGES = Object.freeze(['day', 'week', 'month', 'year'])

/** Cut `text` to `max` characters with a marker saying how much was cut. */
export function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n...[truncated ${text.length - max} characters]`
}

/** The SearXNG request URL for a query. Unknown categories and time ranges are left out, never passed through. */
export function searchUrl(baseUrl, query, { category, timeRange } = {}) {
  const base = String(baseUrl || DEFAULT_SEARXNG_URL).replace(/\/+$/, '')
  const cat = SEARCH_CATEGORIES.includes(String(category)) ? `&categories=${category}` : ''
  const range = TIME_RANGES.includes(String(timeRange)) ? `&time_range=${timeRange}` : ''
  return `${base}/search?q=${encodeURIComponent(query)}&format=json&safesearch=1${cat}${range}`
}

/** Pure: SearXNG JSON to at most `max` cleaned results. */
export function cleanResults(data, max = MAX_RESULTS) {
  const seen = new Set()
  return (Array.isArray(data?.results) ? data.results : [])
    .filter((r) => {
      if (!r || typeof r.url !== 'string' || !/^https?:\/\//i.test(r.url)) return false
      const key = r.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, max)
    .map((r) => ({
      title: truncate(String(r.title ?? ''), MAX_TITLE),
      url: r.url,
      snippet: truncate(String(r.content ?? '').replace(/\s+/g, ' ').trim(), MAX_SNIPPET),
      ...(r.publishedDate ? { published: String(r.publishedDate) } : {}),
      ...(Array.isArray(r.engines) && r.engines.length > 1 ? { engines: r.engines.length } : {}),
    }))
}

/**
 * Search the web through SearXNG.
 *
 * @param {string} query
 * @param {object} [opts]
 * @param {string} [opts.baseUrl] SearXNG base URL (default http://searxng:8080)
 * @param {typeof fetch} [opts.fetchImpl] default globalThis.fetch
 * @param {number} [opts.timeoutMs] default 12 s
 * @param {number} [opts.maxResults] default 6 (1..6)
 * @param {string} [opts.category] general | news | it | science
 * @param {string} [opts.timeRange] day | week | month | year
 * @param {AbortSignal} [opts.signal]
 * @param {() => Date} [opts.now]
 * @returns {Promise<{ok: boolean, status: 'ok'|'no_results'|'offline'|'unavailable'|'invalid', query: string,
 *   retrievedAt?: string, results: Array<{title: string, url: string, snippet: string, published?: string,
 *   engines?: number}>, message?: string, note?: string, summary: string}>}
 */
export async function webSearch(query, opts = {}) {
  const q = String(query ?? '').trim()
  if (!q) return { ok: false, status: 'invalid', query: q, results: [], message: 'web_search needs a non-empty query', summary: 'empty query' }
  if (q.length > MAX_QUERY)
    return { ok: false, status: 'invalid', query: q.slice(0, 80), results: [], message: `query longer than ${MAX_QUERY} characters`, summary: 'query too long' }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  const retrievedAt = (opts.now ?? (() => new Date()))().toISOString()
  const max = Math.min(MAX_RESULTS, Math.max(1, Math.floor(Number(opts.maxResults) || MAX_RESULTS)))

  let data
  try {
    const res = await fetchImpl(searchUrl(opts.baseUrl, q, opts), { signal, headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`the search service answered HTTP ${res.status}`)
    data = await res.json()
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      status: 'unavailable',
      query: q,
      results: [],
      message:
        `The local web search service could not be reached (${truncate(reason, 160)}). ` +
        'Tell the user web search is unavailable right now, then answer from the offline library or general knowledge and say that is what you did.',
      summary: 'web search unavailable',
    }
  }

  const results = cleanResults(data, max)
  if (results.length === 0) {
    const failing = Array.isArray(data?.unresponsive_engines) ? data.unresponsive_engines.length : 0
    if (failing > 0)
      return {
        ok: false,
        status: 'offline',
        query: q,
        results: [],
        message:
          'Web search is offline: every search engine was unreachable, so this machine probably has no internet right now. ' +
          'Tell the user that, then answer from the offline library or general knowledge and say that is what you did.',
        summary: 'offline: no search engine reachable',
      }
    return { ok: true, status: 'no_results', query: q, retrievedAt, results: [], summary: 'no results' }
  }
  return {
    ok: true,
    status: 'ok',
    query: q,
    retrievedAt,
    results,
    note: 'Cite the url of each result you use. Snippets are short: to read a page, call browse_url with its url; do not state details the snippets do not contain.',
    summary: `${results.length} result${results.length === 1 ? '' : 's'}`,
  }
}
