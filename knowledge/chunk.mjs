// Behaviour adapted from Fraymus Ultimate admin/app/services/rag_service.ts (embedAndStoreText) and admin/app/utils/zim_html.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Chunking as Fraymus does it:
// - Text is cut into windows of TARGET_TOKENS_PER_CHUNK × CHAR_TO_TOKEN_RATIO = 3000 characters, overlapping by
//   CHUNK_OVERLAP_TOKENS × CHAR_TO_TOKEN_RATIO = 300 characters (Fraymus runs chonkie's TokenChunker with a
//   character tokenizer: plain character windows, step 2700, the last window ends at the end of the text).
// - Each chunk is then held under MAX_SAFE_TOKENS together with the document prefix (word-boundary truncation).
// - Pages with headings are first split into sections (h2/h3/h4 for HTML; "##"/"###"/"####" for Markdown, the same
//   rule applied to Markdown), and only when at least two real sections of 100+ characters exist; "See also" and
//   similar sections are dropped. Every chunk carries its section heading, which the search's heading boost reads.
// - Keywords are stored per chunk (title and heading words first, then content words), for the keyword rerank.

import {
  CHAR_TO_TOKEN_RATIO,
  CHUNK_OVERLAP_TOKENS,
  MAX_SAFE_TOKENS,
  SEARCH_DOCUMENT_PREFIX,
  TARGET_TOKENS_PER_CHUNK,
  estimateTokenCount,
  extractKeywords,
  truncateToTokenLimit,
} from './text.mjs'
import { extractHtml, isNonContentHeading } from './html.mjs'

export const CHUNK_SIZE_CHARS = Math.floor(TARGET_TOKENS_PER_CHUNK * CHAR_TO_TOKEN_RATIO)
export const CHUNK_OVERLAP_CHARS = Math.floor(CHUNK_OVERLAP_TOKENS * CHAR_TO_TOKEN_RATIO)

/** Character windows: [0, size), [size-overlap, 2·size-overlap), … the last one ends at the end of the text. */
export function splitWindows(text, size = CHUNK_SIZE_CHARS, overlap = CHUNK_OVERLAP_CHARS) {
  text = String(text)
  if (!(size > 0) || !(overlap >= 0) || overlap >= size) throw new RangeError('need size > overlap >= 0')
  const out = []
  if (!text) return out
  const step = size - overlap
  for (let start = 0; start < text.length; start += step) {
    const end = Math.min(start + size, text.length)
    out.push({ start, end, text: text.slice(start, end) })
    if (end === text.length) break
  }
  return out
}

/** Split Markdown at ATX headings of level 2 to 4; "# Title" is the title. Headings inside code fences are text. */
export function markdownSections(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n')
  let title = ''
  let fence = null
  let current = { heading: 'Introduction', level: 2, lines: [] }
  const raw = []
  const flush = () => {
    const text = current.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    if (text) raw.push({ heading: current.heading, level: current.level, text })
  }
  for (const line of lines) {
    const f = /^\s{0,3}(```|~~~)/.exec(line)
    if (f) {
      if (fence === null) fence = f[1]
      else if (f[1] === fence) fence = null
      current.lines.push(line)
      continue
    }
    const h = fence === null ? /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line) : null
    if (h && h[1].length === 1 && !title) {
      title = h[2].trim()
      continue
    }
    if (h && h[1].length >= 2 && h[1].length <= 4) {
      flush()
      current = { heading: h[2].trim() || 'Section', level: h[1].length, lines: [] }
      continue
    }
    current.lines.push(line)
  }
  flush()
  const real = raw.filter(
    (s) => s.level <= 3 && s.heading.length >= 3 && !isNonContentHeading(s.heading) && s.text.length >= 100
  )
  const structured = real.length >= 2
  const text = String(markdown).trim()
  const sections = structured
    ? raw.filter((s) => !isNonContentHeading(s.heading))
    : text
      ? [{ heading: title || 'Content', level: 2, text }]
      : []
  return { title, structured, sections }
}

/** Sections of a document by format: "text" (one block), "markdown" or "html". */
export function sectionsOf(text, format = 'text', title = '') {
  if (format === 'markdown') return markdownSections(text)
  if (format === 'html') return extractHtml(text)
  const body = String(text).trim()
  return { title, structured: false, sections: body ? [{ heading: title || 'Content', level: 2, text: body }] : [] }
}

/**
 * Chunk a document.
 * @param {object} doc
 * @param {string} doc.docId
 * @param {string} [doc.title]
 * @param {string} [doc.source]   url or path
 * @param {string} [doc.text]
 * @param {'text'|'markdown'|'html'} [doc.format]
 * @param {{heading:string, level:number, text:string}[]} [doc.sections]  already split (overrides text/format)
 * @returns {{docId:string, index:number, title:string, source:string, section:string, sectionLevel:number,
 *            text:string, keywords:string[]}[]}
 */
export function chunkDocument(doc, { size = CHUNK_SIZE_CHARS, overlap = CHUNK_OVERLAP_CHARS, prefix = SEARCH_DOCUMENT_PREFIX } = {}) {
  if (!doc?.docId) throw new TypeError('docId is required')
  let title = doc.title ?? ''
  let sections = doc.sections
  if (!sections) {
    const parsed = sectionsOf(doc.text ?? '', doc.format ?? 'text', title)
    if (!title && parsed.title) title = parsed.title
    sections = parsed.sections
  }
  const maxTokens = MAX_SAFE_TOKENS - estimateTokenCount(prefix)
  const out = []
  for (const s of sections) {
    const structural = extractKeywords([title, s.heading].filter(Boolean).join(' '))
    for (const w of splitWindows(s.text, size, overlap)) {
      const text = truncateToTokenLimit(w.text.trim(), maxTokens)
      if (!text) continue
      const keywords = [...new Set([...structural, ...extractKeywords(text)])]
      out.push({
        docId: doc.docId,
        index: out.length,
        title,
        source: doc.source ?? '',
        section: s.heading ?? '',
        sectionLevel: s.level ?? 2,
        text,
        keywords,
      })
    }
  }
  return out
}
