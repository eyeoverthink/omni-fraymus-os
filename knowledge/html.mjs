// Behaviour adapted from Fraymus Ultimate admin/app/utils/zim_html.ts, admin/app/services/zim_extraction_service.ts and admin/constants/zim_extraction.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// A small HTML-to-text extractor (no dependencies; Fraymus uses cheerio). It removes the same non-content parts
// Fraymus removes, splits the page into sections at h2/h3/h4 headings, drops "See also"/"References"-style
// sections, and decides like Fraymus whether the page is "structured" (at least two real sections of 100+
// characters) or should be kept as one block of text.
// It is a tolerant scanner, not a full HTML parser: malformed nesting is handled by depth counting per tag name.

/** Elements removed with their content. */
export const REMOVED_TAGS = new Set([
  'script',
  'style',
  'nav',
  'header',
  'footer',
  'noscript',
  'iframe',
  'svg',
  'template',
  'form',
  'button',
])
/** Elements removed when their class list contains one of these (Fraymus' HTML_SELECTORS_TO_REMOVE). */
export const REMOVED_CLASSES = new Set([
  'navbox',
  'sidebar',
  'infobox',
  'mw-editsection',
  'reference',
  'reflist',
  'toc',
  'noprint',
  'mw-jump-link',
  'mw-headline-anchor',
  'navbar',
  'hatnote',
  'ambox',
  'sistersitebox',
  'portal',
])
export const REMOVED_IDS = new Set(['coordinates'])

export const NON_CONTENT_HEADING_PATTERNS = [
  /^see also$/i,
  /^references$/i,
  /^external links$/i,
  /^further reading$/i,
  /^notes$/i,
  /^bibliography$/i,
  /^navigation$/i,
]
export const isNonContentHeading = (h) => NON_CONTENT_HEADING_PATTERNS.some((p) => p.test(String(h).trim()))

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const BLOCK = new Set([
  'p', 'div', 'br', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'table', 'tr', 'section', 'article', 'main', 'aside',
  'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'figure', 'figcaption', 'hr', 'tbody', 'thead',
])

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©',
  reg: '®', trade: '™', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', deg: '°', middot: '·', bull: '•',
  times: '×', divide: '÷', plusmn: '±', frac12: '½', frac14: '¼', frac34: '¾', micro: 'µ', para: '¶', sect: '§',
  laquo: '«', raquo: '»', euro: '€', pound: '£', yen: '¥', cent: '¢',
}

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    }
    return NAMED[body.toLowerCase()] ?? m
  })
}

const TAG_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null
}

function isRemoved(tag, attrs) {
  if (REMOVED_TAGS.has(tag)) return true
  if (!attrs) return false
  const cls = attr(attrs, 'class')
  if (cls && cls.split(/\s+/).some((c) => REMOVED_CLASSES.has(c))) return true
  const id = attr(attrs, 'id')
  if (id && REMOVED_IDS.has(id)) return true
  return attr(attrs, 'role') === 'navigation'
}

/** Tokens of the document with removed elements (and raw-text elements) already skipped. */
function* tokens(html) {
  const src = String(html)
  // Raw-text elements first: their content may contain "<" that is not markup.
  const cleaned = src.replace(/<(script|style|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  TAG_RE.lastIndex = 0
  let last = 0
  let skipTag = null
  let skipDepth = 0
  let m
  while ((m = TAG_RE.exec(cleaned))) {
    if (m.index > last && !skipTag) yield { text: cleaned.slice(last, m.index) }
    last = TAG_RE.lastIndex
    if (m[2] === undefined) continue // comment, doctype, CDATA, processing instruction
    const closing = m[1] === '/'
    const tag = m[2].toLowerCase()
    const attrs = m[3] || ''
    const selfClosing = VOID.has(tag) || /\/\s*$/.test(attrs)
    if (skipTag) {
      if (tag === skipTag && !selfClosing) {
        if (closing) skipDepth -= 1
        else skipDepth += 1
        if (skipDepth === 0) skipTag = null
      }
      continue
    }
    if (!closing && !selfClosing && isRemoved(tag, attrs)) {
      skipTag = tag
      skipDepth = 1
      continue
    }
    yield { tag, closing, selfClosing }
  }
  if (last < cleaned.length && !skipTag) yield { text: cleaned.slice(last) }
}

const tidy = (s) =>
  s
    .replace(/[ \t\f\v\r ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

/**
 * @returns {{title:string, structured:boolean, sections:{heading:string, level:number, text:string}[], text:string}}
 */
export function extractHtml(html) {
  let title = ''
  let titleTag = ''
  let inTitle = false
  let h1Text = null
  let inH1 = false
  let heading = null // { level, parts } while inside an h2-h4
  let current = { heading: 'Introduction', level: 2, parts: [] }
  const raw = []
  const flush = () => {
    const text = tidy(current.parts.join(''))
    if (text) raw.push({ heading: current.heading, level: current.level, text })
  }

  for (const t of tokens(html)) {
    if (t.text !== undefined) {
      const text = decodeEntities(t.text)
      if (inTitle) titleTag += text
      else if (heading) heading.parts.push(text)
      else if (inH1) h1Text += text // the page title, not section content
      else current.parts.push(text)
      continue
    }
    const { tag, closing } = t
    if (tag === 'title') {
      inTitle = !closing
      continue
    }
    if (/^h[234]$/.test(tag)) {
      if (!closing) {
        flush()
        heading = { level: Number(tag[1]), parts: [] }
      } else if (heading) {
        const h = tidy(heading.parts.join('')).replace(/\[edit\]/gi, '').trim()
        current = { heading: h || 'Section', level: heading.level, parts: [] }
        heading = null
      }
      continue
    }
    if (tag === 'h1') {
      if (!closing && h1Text === null) {
        h1Text = ''
        inH1 = true
      } else if (closing) inH1 = false
    }
    if (tag === 'td' || tag === 'th') {
      current.parts.push(closing ? ' | ' : '')
      continue
    }
    if (BLOCK.has(tag)) {
      if (heading) heading.parts.push(' ')
      else current.parts.push('\n')
    }
  }
  if (heading) current = { heading: tidy(heading.parts.join('')) || 'Section', level: heading.level, parts: [] }
  flush()

  title = tidy(h1Text ?? '') || tidy(titleTag)
  const real = raw.filter(
    (s) => s.level <= 3 && s.heading.length >= 3 && !isNonContentHeading(s.heading) && s.text.length >= 100
  )
  const structured = real.length >= 2
  const fullText = tidy(raw.map((s) => (s.heading === 'Introduction' ? s.text : `${s.heading}\n${s.text}`)).join('\n\n'))
  const sections = structured
    ? raw.filter((s) => !isNonContentHeading(s.heading))
    : fullText
      ? [{ heading: title || 'Content', level: 2, text: fullText }]
      : []
  return { title, structured, sections, text: fullText }
}
