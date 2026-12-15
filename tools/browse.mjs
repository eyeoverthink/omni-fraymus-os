// Adapted from Fraymus Ultimate install/browse/app.py (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
/**
 * browse_url: fetch one public web page and return it as readable text.
 *
 * SSRF guard: http/https only, no credentials in the URL, every address the host name resolves to must be globally
 * routable (no private, loopback, link-local, CGNAT, multicast, reserved, documentation or metadata address). The
 * check runs after DNS and again on every redirect, and the socket goes to the address that was checked (a custom
 * `lookup` returns it, so there is no second DNS lookup and DNS rebinding cannot swap it). The Host header and TLS SNI
 * keep the original name. Time, size and redirect count are capped.
 *
 * This module never decides approvals; it takes a URL the gate has already allowed and returns a result object.
 * It never throws for a bad URL or a failed fetch: the result has status ok | blocked | offline | error | unsupported.
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { promises as dnsPromises } from 'node:dns'

export const MAX_BYTES = 3_000_000
export const MAX_TEXT_CHARS = 12_000
export const TOTAL_TIMEOUT_MS = 15_000
export const MAX_REDIRECTS = 5
export const MAX_URL_LENGTH = 2048
const PER_CONNECTION_MS = 8_000
export const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) OmniFraymus-browse/1.0 (+offline-first assistant)'
const PROBE_HOSTS = ['one.one.one.one', 'dns.google']

export class BrowseError extends Error {
  constructor(message, status = 'error') {
    super(message)
    this.status = status
  }
}
const blocked = (m) => new BrowseError(m, 'blocked')
const offline = (m) => new BrowseError(m, 'offline')
const unsupported = (m) => new BrowseError(m, 'unsupported')

// ---------------------------------------------------------------------------------------------------------------
// Address policy (written here, not taken from a library)
// ---------------------------------------------------------------------------------------------------------------

/** Dotted-quad IPv4 to a BigInt, or null. */
export function parseIPv4(s) {
  if (typeof s !== 'string' || !net.isIPv4(s)) return null
  const p = s.split('.').map(Number)
  return BigInt(((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3])
}

/** IPv6 text (with optional embedded IPv4 and zone id) to a BigInt, or null. */
export function parseIPv6(raw) {
  if (typeof raw !== 'string') return null
  let s = raw.split('%', 1)[0]
  if (!net.isIPv6(s)) return null
  const lastColon = s.lastIndexOf(':')
  const tail = s.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail)
    if (v4 === null) return null
    const n = Number(v4)
    s = s.slice(0, lastColon + 1) + (n >>> 16).toString(16) + ':' + (n & 0xffff).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  let groups
  if (halves.length === 1) {
    if (left.length !== 8) return null
    groups = left
  } else {
    const fill = 8 - left.length - right.length
    if (fill < 1) return null
    groups = [...left, ...Array(fill).fill('0'), ...right]
  }
  let v = 0n
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
    v = (v << 16n) | BigInt(parseInt(g, 16))
  }
  return v
}

/** "10.0.0.0/8" or "fc00::/7" to {version, base, prefix}. Throws on a malformed CIDR. */
export function parseCidr(cidr) {
  const [addr, len, extra] = String(cidr).trim().split('/')
  if (extra !== undefined) throw new Error(`bad CIDR ${cidr}`)
  const v4 = parseIPv4(addr)
  const version = v4 !== null ? 4 : 6
  const base = v4 !== null ? v4 : parseIPv6(addr)
  const bits = version === 4 ? 32 : 128
  const prefix = len === undefined ? bits : Number(len)
  if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > bits || !/^\d*$/.test(len ?? ''))
    throw new Error(`bad CIDR ${cidr}`)
  return { version, base, prefix, bits }
}

function inCidr(value, version, c) {
  if (c.version !== version) return false
  const shift = BigInt(c.bits - c.prefix)
  return value >> shift === c.base >> shift
}

/** IPv4 ranges that are not globally reachable (IANA special-purpose registry plus metadata and CGNAT). */
export const BLOCKED_V4 = [
  '0.0.0.0/8', // "this network"
  '10.0.0.0/8', // private
  '100.64.0.0/10', // carrier-grade NAT / tailnets
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local, cloud metadata 169.254.169.254
  '172.16.0.0/12', // private
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // TEST-NET-1
  '192.88.99.0/24', // 6to4 relay anycast (deprecated)
  '192.168.0.0/16', // private
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // TEST-NET-2
  '203.0.113.0/24', // TEST-NET-3
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, includes 255.255.255.255
].map(parseCidr)

/** IPv6: only global unicast 2000::/3 can pass, minus these. Everything outside 2000::/3 is refused. */
const GLOBAL_UNICAST_V6 = parseCidr('2000::/3')
export const BLOCKED_V6 = [
  '2001::/23', // IETF protocol assignments (Teredo 2001::/32, ORCHID, ...)
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4 (embeds arbitrary IPv4, including private space)
  '3fff::/20', // documentation
].map(parseCidr)

/** ::ffff:a.b.c.d as a dotted IPv4 string, or null. */
export function ipv4Mapped(ip) {
  const v = parseIPv6(ip)
  if (v === null || v >> 32n !== 0xffffn) return null
  const n = Number(v & 0xffffffffn)
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

/**
 * True when `ip` is a globally routable unicast address. IPv4-mapped IPv6 is judged as its IPv4 address.
 * `extraBlocked` is a list of CIDR strings refused in addition (for example the Docker networks).
 */
export function isPublicAddress(ip, extraBlocked = []) {
  if (typeof ip !== 'string') return false
  const raw = ip.split('%', 1)[0]
  const mapped = ipv4Mapped(raw)
  const text = mapped ?? raw
  const extra = extraBlocked.map((c) => (typeof c === 'string' ? parseCidr(c) : c))
  const v4 = parseIPv4(text)
  if (v4 !== null) return ![...BLOCKED_V4, ...extra].some((c) => inCidr(v4, 4, c))
  const v6 = parseIPv6(text)
  if (v6 === null) return false
  if (!inCidr(v6, 6, GLOBAL_UNICAST_V6)) return false
  return ![...BLOCKED_V6, ...extra].some((c) => inCidr(v6, 6, c))
}

// ---------------------------------------------------------------------------------------------------------------
// URL and DNS checks
// ---------------------------------------------------------------------------------------------------------------

/** Scheme, host and credentials check. Returns {scheme, host, port, path, href}; throws BrowseError. */
export function checkUrl(url) {
  if (typeof url !== 'string' || !url.trim() || url.length > MAX_URL_LENGTH) throw new BrowseError('URL missing or too long')
  let u
  try {
    u = new URL(url.trim())
  } catch {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url.trim())?.[1]
    if (scheme && !/^https?$/i.test(scheme)) throw blocked(`only http and https URLs can be opened (got ${scheme.toLowerCase()})`)
    throw new BrowseError('URL could not be parsed')
  }
  const scheme = u.protocol.replace(/:$/, '').toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') throw blocked(`only http and https URLs can be opened (got ${scheme || 'none'})`)
  if (u.username || u.password) throw blocked('URLs with a user name or password are not opened')
  let host = u.hostname
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host) throw new BrowseError('URL has no host')
  const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : 80
  const path = (u.pathname || '/') + (u.search || '')
  u.hash = ''
  return { scheme, host, port, path, href: u.href }
}

const defaultResolver = async (host) => dnsPromises.lookup(host, { all: true, verbatim: true })

async function defaultNetworkUp() {
  for (const h of PROBE_HOSTS) {
    try {
      await dnsPromises.lookup(h)
      return true
    } catch {
      /* try the next */
    }
  }
  return false
}

/**
 * Every address `host` resolves to must pass `allow`; returns the one to connect to ({address, family}, IPv4 first).
 * An IP literal is checked as is, without DNS.
 */
export async function resolveChecked(host, { resolver = defaultResolver, allow = isPublicAddress, networkUp = defaultNetworkUp } = {}) {
  let answers
  if (net.isIP(host)) answers = [{ address: host, family: net.isIP(host) }]
  else {
    try {
      answers = await resolver(host)
    } catch (e) {
      if (!(await networkUp())) throw offline('no internet: DNS lookups are failing')
      throw new BrowseError(`could not resolve host ${JSON.stringify(host)} (${e?.code ?? e?.message ?? e})`)
    }
  }
  const ips = []
  for (const a of Array.isArray(answers) ? answers : []) {
    const address = typeof a === 'string' ? a : a?.address
    if (typeof address === 'string' && !ips.includes(address)) ips.push(address)
  }
  if (!ips.length) throw new BrowseError(`host ${JSON.stringify(host)} has no address`)
  if (ips.some((ip) => !allow(ip)))
    throw blocked('that host resolves to a private, local or reserved address; only public web pages can be opened')
  // connect to the IPv4 form of a mapped address; prefer IPv4 overall
  const usable = ips.map((ip) => ipv4Mapped(ip) ?? ip.split('%', 1)[0])
  usable.sort((a, b) => net.isIP(a) - net.isIP(b))
  return { address: usable[0], family: net.isIP(usable[0]) }
}

// ---------------------------------------------------------------------------------------------------------------
// One pinned HTTP(S) request
// ---------------------------------------------------------------------------------------------------------------

function pinnedRequest({ scheme, host, port, path, address, family, deadline, maxBytes, userAgent, signal }) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return reject(new BrowseError('timed out'))
    const mod = scheme === 'https' ? https : http
    const lookup = (_hostname, options, cb) => {
      if (options && options.all) cb(null, [{ address, family }])
      else cb(null, address, family)
    }
    let settled = false
    let res = null
    const chunks = []
    let size = 0
    let truncated = false
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn(v)
    }
    const done = () =>
      finish(resolve, {
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks, size),
        truncated,
      })
    const req = mod.request({
      protocol: scheme + ':',
      host,
      port,
      path,
      method: 'GET',
      lookup,
      agent: false,
      servername: net.isIP(host) ? undefined : host,
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
        'Accept-Encoding': 'identity',
        'Accept-Language': 'en;q=0.9,*;q=0.5',
      },
      timeout: Math.min(PER_CONNECTION_MS, remaining),
    })
    const timer = setTimeout(() => {
      if (res) {
        truncated = true
        done()
      } else finish(reject, new BrowseError('timed out'))
      req.destroy()
    }, remaining)
    const onAbort = () => {
      finish(reject, new BrowseError('cancelled'))
      req.destroy()
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('timeout', () => {
      if (res) {
        truncated = true
        done()
      } else finish(reject, new BrowseError('timed out connecting'))
      req.destroy()
    })
    req.on('error', (e) => finish(reject, e))
    req.on('response', (r) => {
      res = r
      if ([301, 302, 303, 307, 308].includes(r.statusCode)) {
        done()
        r.destroy()
        return
      }
      r.on('data', (chunk) => {
        if (settled) return
        const room = maxBytes - size
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room))
          size += room
          truncated = chunk.length > room || truncated
          if (chunk.length > room) {
            done()
            r.destroy()
            req.destroy()
          }
          return
        }
        chunks.push(chunk)
        size += chunk.length
      })
      r.on('end', done)
      r.on('aborted', () => {
        truncated = true
        done()
      })
      r.on('error', () => {
        truncated = true
        done()
      })
    })
    req.end()
  })
}

/**
 * GET with redirects, each hop re-checked and pinned. Returns {finalUrl, status, contentType, body, truncated, address}.
 * Throws BrowseError.
 */
export async function fetchPinned(url, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_BYTES
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS
  const deadline = Date.now() + (opts.timeoutMs ?? TOTAL_TIMEOUT_MS)
  const allow = opts.allowAddress ?? ((ip) => isPublicAddress(ip, opts.extraBlockedCidrs ?? []))
  const resolver = opts.resolver ?? defaultResolver
  const networkUp = opts.networkUp ?? defaultNetworkUp
  let current = url
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { scheme, host, port, path, href } = checkUrl(current)
    current = href
    const { address, family } = await resolveChecked(host, { resolver, allow, networkUp })
    opts.onConnect?.({ scheme, host, port, path, address })
    let got
    try {
      got = await pinnedRequest({
        scheme,
        host,
        port,
        path,
        address,
        family,
        deadline,
        maxBytes,
        userAgent: opts.userAgent ?? USER_AGENT,
        signal: opts.signal,
      })
    } catch (e) {
      if (e instanceof BrowseError) throw e
      if (!(await networkUp())) throw offline('no internet: the connection failed and DNS lookups are failing')
      throw new BrowseError(`connection failed (${e?.code ?? e?.message ?? e})`)
    }
    if ([301, 302, 303, 307, 308].includes(got.status)) {
      const loc = got.headers.location
      if (!loc) throw new BrowseError(`redirect (${got.status}) without a Location`)
      try {
        current = new URL(String(loc), current).href
      } catch {
        throw new BrowseError('redirect to an invalid URL')
      }
      continue
    }
    return {
      finalUrl: current,
      status: got.status,
      contentType: String(got.headers['content-type'] ?? '').toLowerCase(),
      body: got.body,
      truncated: got.truncated,
      address,
    }
  }
  throw new BrowseError(`more than ${maxRedirects} redirects`)
}

// ---------------------------------------------------------------------------------------------------------------
// Content: decoding and HTML to readable text
// ---------------------------------------------------------------------------------------------------------------

/** Decode a body using the charset from Content-Type or a <meta charset>, falling back to UTF-8. */
export function decodeBody(body, contentType = '') {
  let enc = /charset=["']?([\w.:-]+)/i.exec(contentType)?.[1]
  if (!enc) enc = /<meta[^>]+charset=["']?([\w.:-]+)/i.exec(body.subarray(0, 4096).toString('latin1'))?.[1]
  try {
    return new TextDecoder(enc || 'utf-8').decode(body)
  } catch {
    return new TextDecoder('utf-8').decode(body)
  }
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
  copy: '©', reg: '®', trade: '™', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  bull: '•', middot: '·', laquo: '«', raquo: '»', deg: '°', times: '×', euro: '€',
  pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', shy: '',
}

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ''
    }
    const v = NAMED_ENTITIES[e.toLowerCase()]
    return v === undefined ? m : v
  })
}

export function titleFromHtml(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html) ?? /<h1[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html)
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 300) : ''
}

/** The slice from the first opening `tag` to the last closing `tag`, or null. */
function outerSlice(html, tag) {
  const open = new RegExp(`<${tag}\\b[^>]*>`, 'i').exec(html)
  if (!open) return null
  const close = html.toLowerCase().lastIndexOf(`</${tag}`)
  if (close <= open.index) return null
  return html.slice(open.index + open[0].length, close)
}

function stripBlocks(html, tags) {
  const re = new RegExp(`<(${tags.join('|')})\\b[\\s\\S]*?<\\/\\1\\s*>`, 'gi')
  let prev
  do {
    prev = html
    html = html.replace(re, ' ')
  } while (html !== prev)
  return html
}

function markupToText(html) {
  let s = html
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (_m, n) => '\n\n' + '#'.repeat(Number(n)) + ' ')
  s = s.replace(/<\/h[1-6]\s*>/gi, '\n\n')
  s = s.replace(/<li\b[^>]*>/gi, '\n- ')
  s = s.replace(/<\/?(p|div|section|article|main|header|table|thead|tbody|ul|ol|dl|blockquote|pre|figure|figcaption|address|details|summary|hr)\b[^>]*>/gi, '\n\n')
  s = s.replace(/<\/?(tr|dt|dd)\b[^>]*>/gi, '\n')
  s = s.replace(/<\/(td|th)\s*>/gi, ' \t ')
  s = s.replace(/<[^>]*>/g, '')
  s = decodeEntities(s)
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v ]+/g, ' ').trim())
    .join('\n')
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Readable text from HTML: scripts, styles, navigation, headers, footers, asides and forms are dropped; <main> or
 * <article> is preferred when it holds real text; headings become "#" lines and list items "- " lines.
 */
export function htmlToText(html) {
  let s = String(html).replace(/<!--[\s\S]*?-->/g, ' ')
  s = stripBlocks(s, ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'canvas', 'head'])
  const body = outerSlice(s, 'body') ?? s
  for (const tag of ['main', 'article']) {
    const part = outerSlice(body, tag)
    if (part) {
      const text = markupToText(stripBlocks(part, ['nav', 'aside', 'form', 'footer']))
      if (text.length >= 200) return text
    }
  }
  return markupToText(stripBlocks(body, ['nav', 'aside', 'form', 'footer', 'header']))
}

/** Returns {title, text, extractor}; throws BrowseError('unsupported') for binary content. */
export function extract(body, contentType) {
  if (contentType.includes('pdf') || body.subarray(0, 5).toString('latin1') === '%PDF-')
    throw unsupported('PDF files cannot be read yet')
  const text = decodeBody(body, contentType)
  if (contentType.includes('json')) return { title: '', text, extractor: 'raw-json' }
  if (contentType.startsWith('text/plain') || contentType.startsWith('text/markdown'))
    return { title: '', text, extractor: 'raw-text' }
  if (contentType && !contentType.includes('html') && !contentType.includes('xml'))
    throw unsupported(`cannot read ${contentType.split(';')[0].trim()} content`)
  return { title: titleFromHtml(text), text: htmlToText(text), extractor: 'html-text' }
}

/**
 * Fetch `url` safely and return readable text.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {(host: string) => Promise<Array<{address: string, family: number}>>} [opts.resolver] DNS (default dns.lookup all)
 * @param {(ip: string) => boolean} [opts.allowAddress] address policy (default isPublicAddress); tests override it
 * @param {string[]} [opts.extraBlockedCidrs] refused in addition to the default policy
 * @param {() => Promise<boolean>} [opts.networkUp] tells "offline" apart from "no such host"
 * @param {number} [opts.maxBytes] body cap (default 3 MB)
 * @param {number} [opts.maxChars] text cap (default 12,000)
 * @param {number} [opts.timeoutMs] total time (default 15 s)
 * @param {number} [opts.maxRedirects] default 5
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{status: 'ok', url: string, finalUrl: string, httpStatus: number, title: string, text: string,
 *   truncated: boolean, extractor: string, contentType: string, bytes: number, address: string}
 *   | {status: 'blocked'|'offline'|'error'|'unsupported', url: string, message: string}>}
 */
export async function browseUrl(url, opts = {}) {
  try {
    const got = await fetchPinned(url, opts)
    const { title, text, extractor } = extract(got.body, got.contentType)
    const maxChars = opts.maxChars ?? MAX_TEXT_CHARS
    const cut = text.length > maxChars
    return {
      status: 'ok',
      url,
      finalUrl: got.finalUrl,
      httpStatus: got.status,
      title,
      text: cut ? text.slice(0, maxChars) + `\n\n...[truncated, ${text.length - maxChars} more characters]` : text,
      truncated: cut || got.truncated,
      extractor,
      contentType: got.contentType,
      bytes: got.body.length,
      address: got.address,
    }
  } catch (e) {
    if (e instanceof BrowseError) return { status: e.status, url, message: e.message }
    return { status: 'error', url, message: `${e?.name ?? 'Error'}: ${e?.message ?? e}` }
  }
}
