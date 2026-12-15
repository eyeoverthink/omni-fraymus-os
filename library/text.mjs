// Adapted from Fraymus Ultimate admin/app/utils/library_text.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
// pageText() is new in Omni Fraymus OS (Fraymus used cheerio for whole-page text; this repository has no dependencies).
//
// Pure text helpers for the library: entity decoding, the opening paragraphs of an article, the words that carry a
// question's subject, and the title matching that decides whether a library page is worth citing.

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  minus: '−',
}

/** Decode the HTML entities kiwix pages use (named ones above, decimal and hex). Unknown names are left as written. */
export const decodeEntities = (s) =>
  String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n =
        e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })

const SKIP = new Set(['table', 'style', 'script', 'sup', 'figure', 'math'])

/**
 * Paragraph text before the first <h2>, skipping tables, references, figures and maths. Paragraphs of 40 characters
 * or fewer are dropped (they are captions and stubs, not the article's opening). Pure.
 * @param {string} html
 * @returns {string}
 */
export function openingText(html) {
  const src = String(html).replace(/<!--[\s\S]*?-->/g, '')
  const paras = []
  let cur = []
  let inP = false
  let skip = 0
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>|([^<]+)|</g
  let m
  while ((m = re.exec(src))) {
    const [, end, rawTag, selfClose, text] = m
    if (text !== undefined || !rawTag) {
      if (inP && !skip) cur.push(text ?? '<')
      continue
    }
    const tag = rawTag.toLowerCase()
    if (!end) {
      if (tag === 'h2' && paras.length) break
      if (SKIP.has(tag)) {
        if (!selfClose) skip++
      } else if (tag === 'p' && !skip) {
        inP = true
        cur = []
      }
    } else if (SKIP.has(tag) && skip) skip--
    else if (tag === 'p' && inP) {
      inP = false
      const t = decodeEntities(cur.join('')).replace(/\s+/g, ' ').trim()
      if (t.length > 40) paras.push(t)
    }
  }
  return paras.join(' ')
}

// Elements whose content is never readable text.
const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'head', 'sup', 'iframe', 'object'])
// Elements that end a line of text.
const BLOCK = new Set([
  'p', 'div', 'br', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table',
  'section', 'article', 'header', 'footer', 'blockquote', 'pre', 'figcaption', 'hr', 'details', 'summary', 'main',
])

/**
 * The readable text of a whole page: scripts, styles and reference markers dropped, one line per block element
 * (no blank lines), table cells separated by " | ", entities decoded. Pure.
 * @param {string} html
 * @returns {string}
 */
export function pageText(html) {
  const src = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  const out = []
  let drop = 0
  let dropTag = ''
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>|<![^>]*>|<\?[^>]*>|([^<]+)|</g
  let m
  while ((m = re.exec(src))) {
    const [whole, end, rawTag, selfClose, text] = m
    if (!rawTag) {
      // text, a stray "<", or a doctype / processing instruction (dropped)
      if (!drop && (text !== undefined || whole === '<')) out.push(text ?? '<')
      continue
    }
    const tag = rawTag.toLowerCase()
    if (drop) {
      // inside a dropped element only its own nesting matters
      if (tag === dropTag) drop += end ? -1 : selfClose ? 0 : 1
      continue
    }
    if (!end && DROP.has(tag) && !selfClose) {
      drop = 1
      dropTag = tag
      continue
    }
    if (BLOCK.has(tag)) out.push('\n')
    else if (tag === 'td' || tag === 'th') out.push(end ? ' | ' : '')
  }
  return decodeEntities(out.join(''))
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v ]+/g, ' ').replace(/(\s*\|\s*)+$/, '').trim())
    .filter(Boolean)
    .join('\n')
}

// Words of a question that say nothing about its subject.
const FILLER = new Set(
  (
    'a an the and or but if then so to of in on at by for with from into about as is are was were be been being do does did ' +
    'have has had i me my we us our you your he she it its they them their someone something what which who whom whose ' +
    'when where why how should would could can will may might must right now just really very please tell explain show ' +
    'give help need want know find get make way best good some any there here this that these those like more most also ' +
    'only not much many whether'
  ).split(' ')
)

/**
 * The words of a question that carry its subject. Pure.
 * @param {string} q
 * @returns {string[]}
 */
export function contentWords(q) {
  return (
    (String(q).toLowerCase().match(/[a-z0-9][a-z0-9'+#.-]*/g) || [])
      .map((w) => w.replace(/'s$/, '').replace(/[.]+$/, ''))
      // a number of up to three digits says nothing about a subject ("17 times 23" matched "2022–23 … Volleyball
      // League"); four digits stay, since a year names one ("1066", "1918 flu")
      .filter((w) => w.length > 1 && !FILLER.has(w) && !/^\d{1,3}$/.test(w))
  )
}

// A request to make something (a poem, a joke) or to work something out (17 × 23) is not a question about a subject,
// and a library page cannot improve the answer. Seen live in Fraymus: "a poem about my cat" was given Hemingway's
// "Cat in the Rain" as a source, "17 times 23" a volleyball league.
const MAKE_REQUEST = new RegExp(
  String.raw`^\s*(?:please\s+|can you\s+|could you\s+)?(?:write|compose|make up|draft|create|generate|invent)\b[\s\S]*\b(?:poems?|haikus?|limericks?|sonnets?|songs?|lyrics|raps?|stor(?:y|ies)|jokes?|riddles?|slogans?|names?)\b`,
  'i'
)
const MATH_WORDS = new Set(
  'times plus minus divided multiplied by over squared cubed root percent sum product difference calculate compute equals x'.split(
    ' '
  )
)

/**
 * Whether a question is worth a library lookup at all (not a request to make or calculate something). Pure.
 * @param {string} q
 * @returns {boolean}
 */
export function wantsLibraryLookup(q) {
  if (MAKE_REQUEST.test(String(q))) return false
  const words = contentWords(q)
  if (/\d/.test(String(q)) && words.every((w) => MATH_WORDS.has(w))) return false
  return words.length > 0
}

/** The stem rule: a trailing "ies", "es" or "s" is dropped, so "Cats" and "cat" are one word. */
export const stem = (w) => String(w).replace(/(ies|es|s)$/, '')

/**
 * How many of the question's content words a title holds (by stem). Pure.
 * @param {string} title
 * @param {string[]} words
 */
export function titleOverlap(title, words) {
  const t = new Set(contentWords(title).map(stem))
  return new Set(words.map(stem).filter((w) => t.has(w))).size
}

/**
 * Among search hits, the one whose title holds the most of the question's content words: at least one, else null.
 * Ties keep the library's own ranking. Pure.
 * @template {{title: string}} T
 * @param {T[]} hits
 * @param {string[]} words
 * @returns {{h: T, o: number} | null}
 */
export function pickBest(hits, words) {
  let best = null
  for (const h of hits) {
    const o = titleOverlap(h.title, words)
    if (o >= 1 && (!best || o > best.o)) best = { h, o }
  }
  return best
}
