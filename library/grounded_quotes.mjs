// Adapted from Fraymus Ultimate admin/app/utils/grounded_quotes.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Grounded quotes. After an answer is written, each cited source is checked against it: a source counts as quoted
// only when the answer repeats a run of its words or a specific number from it. The sentence of the page that
// matched is attached to the source as its quote, so the reader can see what the answer took from where. Sources the
// answer does not use stay listed, marked as consulted only. Nothing is hidden; no model is asked. Pure.
//
// Why: listing every passage the model was shown as a "Source" reads as the source saying what the model wrote from
// memory (seen live in Fraymus: a dosing answer from memory with the NHS page listed beneath it).

const STOP = new Set(
  (
    'a an the and or but if of to in on at by for with from as is are was were be been being it its this that these ' +
    'those there here which who whom whose what when where why how not no can could should would may might will ' +
    'shall do does did done has have had i you he she we they them his her their our your my me us so than then too ' +
    'very just also about into over under up down out more most some any each such only own same other all both ' +
    'few nor per via one'
  ).split(' ')
)

/**
 * Words of a text, lower case; numbers keep their decimal point and lose thousands separators ("4,000" → "4000").
 * @param {string} text
 * @returns {string[]}
 */
export function words(text) {
  return (String(text || '').toLowerCase().match(/\d+(?:[.,]\d+)*|[\p{L}]+(?:['’][\p{L}]+)?/gu) ?? []).map((w) =>
    /^\d/.test(w) ? w.replace(/,(?=\d{3}\b)/g, '').replace(/,/g, '.') : w.replace(/’/g, "'")
  )
}

const isNumber = (w) => /^\d/.test(w)
/** A number specific enough to count as taken from a page: a decimal, or a whole number of three digits or more. */
const specificNumber = (w) => isNumber(w) && (w.includes('.') || w.length >= 3)
/** Measuring units: "15 km" or "40 mg" is specific even with two digits ("24 hours" is not: time is everywhere). */
const UNITS = new Set(
  'km kilometre kilometer kilometres kilometers mi mile miles m metre meter metres meters ft feet foot cm mm mg g kg gram grams ml l litre liter litres liters percent'.split(
    ' '
  )
)

/**
 * The specific numbers of a word list: decimals, long numbers, and numbers followed by a measuring unit.
 * @param {string[]} ws
 * @returns {Set<string>}
 */
export function specificNumbers(ws) {
  const out = new Set()
  ws.forEach((w, i) => {
    if (!isNumber(w)) return
    if (specificNumber(w)) out.add(w)
    else if (UNITS.has(ws[i + 1] ?? '')) out.add(`${w} ${ws[i + 1]}`)
  })
  return out
}
const contentWord = (w) => !isNumber(w) && w.length > 2 && !STOP.has(w)

/**
 * Sentences of a passage (headings and list items count as their own sentences); fragments under 12 characters
 * are dropped.
 * @param {string} text
 * @returns {string[]}
 */
export function sentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 12)
}

/**
 * Longest run of words shared, in order, by `a` and `b`; returns its words (from `a`).
 * @param {string[]} a
 * @param {string[]} b
 * @returns {string[]}
 */
export function longestSharedRun(a, b) {
  let best = 0
  let end = 0
  let prev = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1
        if (cur[j] > best) {
          best = cur[j]
          end = i
        }
      }
    }
    prev = cur
  }
  return a.slice(end - best, end)
}

/** A run counts as a quote at 5 words or more, at least 3 of them content words. */
export const MIN_RUN_WORDS = 5
export const MIN_RUN_CONTENT = 3
const QUOTE_MAX_CHARS = 280

/**
 * @typedef {object} SentenceMatch
 * @property {string} sentence
 * @property {string[]} run       the longest run of words shared with the answer
 * @property {string[]} numbers   specific numbers shared with the answer and not in the question
 * @property {boolean} grounded   a long enough run, or a number plus a shared content word
 * @property {number} score
 */

/**
 * How one sentence of a page matches the answer. Numbers the question already contained do not count.
 * @param {string} sentence
 * @param {string[]} answer          words(answer)
 * @param {Set<string>} questionNumbers  specificNumbers(words(question))
 * @returns {SentenceMatch}
 */
export function matchSentence(sentence, answer, questionNumbers) {
  const s = words(sentence)
  const run = longestSharedRun(s, answer)
  const runContent = run.filter(contentWord).length
  const answerSet = new Set(answer)
  const answerNumbers = specificNumbers(answer)
  const numbers = [...specificNumbers(s)].filter((n) => answerNumbers.has(n) && !questionNumbers.has(n))
  const sharedContent = new Set(s.filter((w) => contentWord(w) && answerSet.has(w))).size
  const byRun = run.length >= MIN_RUN_WORDS && runContent >= MIN_RUN_CONTENT
  // a specific number with a shared content word in the same sentence is taken from the page
  const byNumber = numbers.length > 0 && sharedContent >= 1
  return {
    sentence,
    run,
    numbers,
    grounded: byRun || byNumber,
    score: runContent * 2 + run.length + numbers.length * 4 + sharedContent * 0.25,
  }
}

/**
 * The part of a sentence worth showing as the quote. A page without sentence breaks (a Q&A page: "edited Mar 06 '18
 * at 05:40 Charlie Brumbaugh 69,741 … 4 Answers 17 For wounds with heavy bleeding …") gives one long "sentence" whose
 * start is page furniture. The quote starts after the last sentence end or the last number before the words the
 * answer took (numbers there are dates, scores and counts), at most 40 words back. Pure.
 * @param {string} sentence
 * @param {string[]} run
 * @returns {string}
 */
const TOKEN = /\d+(?:[.,:]\d+)*|[\p{L}]+(?:['’][\p{L}]+)?/gu
export function quoteSpan(sentence, run) {
  const toks = [...String(sentence).matchAll(TOKEN)].map((m) => ({
    w: words(m[0])[0] ?? m[0].toLowerCase(),
    raw: m[0],
    at: m.index ?? 0,
  }))
  if (!run.length || !toks.length) return sentence
  let start = -1
  for (let i = 0; i + run.length <= toks.length && start < 0; i++) {
    if (run.every((w, k) => toks[i + k].w === w)) start = i
  }
  if (start < 0) return sentence
  let from = start
  while (from > 0 && start - from < 40) {
    const prev = toks[from - 1]
    const gap = sentence.slice(prev.at + prev.raw.length, toks[from].at)
    if (/[.!?]/.test(gap) || /^\d/.test(prev.raw)) break
    from--
  }
  if (from === 0) return sentence
  const cut = sentence.slice(toks[from].at).trim()
  return start - from >= 40 ? `…${cut}` : cut
}

/**
 * A sentence about a different named thing is not what the answer took, even when the wording matches (seen live:
 * an answer about `useEffect` repeated "React makes changes to the DOM" from the line about `useInsertionEffect`).
 * The first code-style name of a sentence (camelCase, snake_case, or name()) must appear in the answer. Pure.
 * @param {string} sentence
 * @param {string} answer
 * @returns {boolean}
 */
const CODE_NAME = /\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[a-z]+_[a-z0-9_]+|[A-Za-z_][A-Za-z0-9_]*(?=\())/
export function namesSomethingElse(sentence, answer) {
  const name = String(sentence).match(CODE_NAME)?.[0]
  if (!name) return false
  return !new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(String(answer))
}

const clip = (s) => (s.length <= QUOTE_MAX_CHARS ? s : s.slice(0, QUOTE_MAX_CHARS - 1).trimEnd() + '…')

/**
 * @typedef {object} ChatSource
 * @property {string} title
 * @property {string} [date]
 * @property {string} [source]
 * @property {boolean} [quoted]  set by groundSources: whether the answer repeats words or a number from this source
 * @property {string} [quote]    set when quoted: the page's sentence it matched (at most 280 characters)
 */

/**
 * The sources with what the answer took from each: `quoted: true` and the matching sentence as `quote`, or
 * `quoted: false` when the answer repeats nothing from it. Quoted sources come first, otherwise the order is kept.
 * A source is matched to the docs whose metadata.source (else archive_title, full_title, article_title) equals the
 * source's `source` (else its `title`). An empty answer or no sources returns `sources` unchanged (the same array).
 * @param {string} answer
 * @param {string} question
 * @param {{ text: string, metadata?: Record<string, any> }[]} docs
 * @param {ChatSource[]} sources
 * @returns {ChatSource[]}
 */
export function groundSources(answer, question, docs, sources) {
  const answerWords = words(answer)
  if (!answerWords.length || !sources.length) return sources
  const questionNumbers = specificNumbers(words(question))
  const keyOf = (d) => d.metadata?.source || d.metadata?.archive_title || d.metadata?.full_title || d.metadata?.article_title
  const checked = sources.map((src, index) => {
    const key = src.source || src.title
    let best = null
    let bestQuote = ''
    for (const doc of docs) {
      if (keyOf(doc) !== key) continue
      const all = sentences(doc.text)
      // a chunk cut in the middle of a word starts with its tail ("ly enough to stop …")
      const cutMidWord = /^[a-z]/.test(String(doc.text).trimStart())
      all.forEach((sentence, i) => {
        if (namesSomethingElse(sentence, answer)) return
        const m = matchSentence(sentence, answerWords, questionNumbers)
        if (!m.grounded || (best?.grounded && m.score <= best.score)) return
        best = m
        let q = m.run.length >= MIN_RUN_WORDS ? quoteSpan(sentence, m.run) : sentence
        if (i === 0 && cutMidWord && q === sentence) q = `…${q.replace(/^\S+\s+/, '')}`
        bestQuote = q
      })
    }
    const out = best?.grounded ? { ...src, quoted: true, quote: clip(bestQuote) } : { ...src, quoted: false }
    return { out, index }
  })
  return checked.sort((a, b) => Number(b.out.quoted) - Number(a.out.quoted) || a.index - b.index).map((c) => c.out)
}
