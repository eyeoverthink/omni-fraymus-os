// Behaviour adapted from Fraymus Ultimate admin/app/services/rag_service.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Text helpers shared by chunking, ingest and search: the token estimate, word-boundary truncation, the nomic task
// prefixes, keyword extraction and the domain query expansion, with Fraymus' constants.

/** nomic-embed-text has a 2K-token context; Fraymus keeps a margin for the prefix and tokenizer variance. */
export const MODEL_CONTEXT_LENGTH = 2048
export const MAX_SAFE_TOKENS = 1600
export const TARGET_TOKENS_PER_CHUNK = 1500
export const CHUNK_OVERLAP_TOKENS = 150
/** Conservative characters per token (technical text tokenizes densely). */
export const CHAR_TO_TOKEN_RATIO = 2

/** Task prefixes nomic-embed-text v1.5 expects. */
export const SEARCH_DOCUMENT_PREFIX = 'search_document: '
export const SEARCH_QUERY_PREFIX = 'search_query: '

export function estimateTokenCount(text) {
  return Math.ceil(String(text).length / CHAR_TO_TOKEN_RATIO)
}

/** Cut text to `maxTokens` (by the estimate), at a space when one falls in the last 20 % of the kept part. */
export function truncateToTokenLimit(text, maxTokens) {
  text = String(text)
  if (estimateTokenCount(text) <= maxTokens) return text
  const maxChars = Math.floor(maxTokens * CHAR_TO_TOKEN_RATIO)
  let truncated = text.substring(0, maxChars)
  const lastSpace = truncated.lastIndexOf(' ')
  if (lastSpace > maxChars * 0.8) truncated = truncated.substring(0, lastSpace)
  return truncated
}

/**
 * English stop words. Fraymus uses the `stopword` npm package; this is a smaller, self-contained list of the
 * common function words (no dependencies allowed here).
 */
export const STOPWORDS = new Set(
  `a about above after again against all am an and any are aren't as at be because been before being below between
  both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from
  further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his
  how how's i i'd i'll i'm i've if in into is isn't it it's its itself let's me more most mustn't my myself no nor
  not of off on once only or other ought our ours ourselves out over own same shan't she she'd she'll she's should
  shouldn't so some such than that that's the their theirs them themselves then there there's these they they'd
  they'll they're they've this those through to too under until up very was wasn't we we'd we'll we're we've were
  weren't what what's when when's where where's which while who who's whom why why's will with won't would wouldn't
  you you'd you'll you're you've your yours yourself yourselves also just may might must shall get got use used
  using one two can will would`
    .split(/\s+/)
    .filter(Boolean)
)

/** Keywords for hybrid scoring: words without punctuation, lower case, longer than 2 letters, no stop words, unique. */
export function extractKeywords(text) {
  const out = []
  const seen = new Set()
  for (const raw of String(text).split(/\s+/)) {
    if (!raw || STOPWORDS.has(raw.toLowerCase())) continue
    const word = raw.replace(/[^\w]/g, '').toLowerCase()
    if (word.length <= 2 || STOPWORDS.has(word) || seen.has(word)) continue
    seen.add(word)
    out.push(word)
  }
  return out
}

/** Fraymus' domain abbreviations, appended to a query that uses them (it serves an offline preparedness library). */
export const FRAYMUS_QUERY_EXPANSIONS = Object.freeze({
  bob: 'bug out bag',
  bov: 'bug out vehicle',
  bol: 'bug out location',
  edc: 'every day carry',
  mre: 'meal ready to eat',
  shtf: 'shit hits the fan',
  teotwawki: 'the end of the world as we know it',
  opsec: 'operational security',
  ifak: 'individual first aid kit',
  ghb: 'get home bag',
  ghi: 'get home in',
  wrol: 'without rule of law',
  emp: 'electromagnetic pulse',
  ham: 'ham amateur radio',
  nbr: 'nuclear biological radiological',
  cbrn: 'chemical biological radiological nuclear',
  sar: 'search and rescue',
  comms: 'communications radio',
  fifo: 'first in first out',
  mylar: 'mylar bag food storage',
  paracord: 'paracord 550 cord',
  ferro: 'ferro rod fire starter',
  bivvy: 'bivvy bivy emergency shelter',
  bdu: 'battle dress uniform',
  gmrs: 'general mobile radio service',
  frs: 'family radio service',
  nbc: 'nuclear biological chemical',
})

/** Append the expansion of every known abbreviation in the query. `expansions` null or {} turns it off. */
export function preprocessQuery(query, expansions = FRAYMUS_QUERY_EXPANSIONS) {
  let expanded = String(query).trim()
  if (!expansions) return expanded
  const extra = []
  for (const word of expanded.toLowerCase().split(/\s+/)) {
    const cleaned = word.replace(/[^\w]/g, '')
    if (Object.hasOwn(expansions, cleaned)) extra.push(expansions[cleaned])
  }
  if (extra.length) expanded = `${expanded} ${extra.join(' ')}`
  return expanded
}
