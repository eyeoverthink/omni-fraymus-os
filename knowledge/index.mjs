// Behaviour adapted from Fraymus Ultimate admin/app/services/rag_service.ts and related files (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Public API of the knowledge module: embedder client, embedder fingerprint, chunking, the SQLite int8 vector
// store, retrieval with Fraymus' time rules, and ingest. See README.md.

export {
  createEmbedder,
  EmbedError,
  DimensionError,
  isConnectionError,
  isContextLengthError,
  DEFAULT_OLLAMA_MODEL,
  EMBED_MAX_INPUT_CHARS,
  EMBED_CONTEXT_SAFE_CHARS,
} from './embedder.mjs'
export { PROBE_TEXT, SAME_OUTPUT, cosine, vectorHash, takeFingerprint, compare } from './fingerprint.mjs'
export {
  splitWindows,
  markdownSections,
  sectionsOf,
  chunkDocument,
  CHUNK_SIZE_CHARS,
  CHUNK_OVERLAP_CHARS,
} from './chunk.mjs'
export { extractHtml, decodeEntities, isNonContentHeading } from './html.mjs'
export {
  openStore,
  normalize,
  quantize,
  dequantize,
  rerankResults,
  applyRelevanceFloor,
  applySourceDiversity,
  estimateSize,
  storageVerdict,
  EmbedderNotBoundError,
  EmbedderMismatchError,
  QUANTILE,
} from './store.mjs'
export {
  createRetriever,
  realClock,
  SEARCH_TIMEOUT_MS,
  WARMUP_CAP_MS,
  LATE_SEARCHES_BEFORE_BACKOFF,
  SLOW_SEARCH_BACKOFF_MS,
  RAG_MIN_FINAL_SCORE,
} from './retrieve.mjs'
export { createIngestor, contentHash, CHUNKER_VERSION, FORMAT_BY_EXTENSION } from './ingest.mjs'
export {
  extractKeywords,
  preprocessQuery,
  truncateToTokenLimit,
  estimateTokenCount,
  FRAYMUS_QUERY_EXPANSIONS,
  SEARCH_DOCUMENT_PREFIX,
  SEARCH_QUERY_PREFIX,
} from './text.mjs'
