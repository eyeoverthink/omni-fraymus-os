# knowledge/

Document search for Omni Fraymus OS (DESIGN.md §4.6): ingest documents, embed them with the configured embedding
model, keep them in SQLite as int8 vectors, and retrieve with a hard time limit and a library fallback.
Node 24+, ES modules, no npm dependencies (SQLite through `node:sqlite`).

Behaviour comes from Fraymus Ultimate (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD):
`admin/app/services/rag_service.ts`, `rag_pipeline_service.ts`, `ollama_service.ts`, `admin/app/utils/kb_memory.ts`,
`host_ai.ts`, `embed_server.ts`, `zim_html.ts`, `misc.ts`, `admin/constants/ollama.ts` and `zim_extraction.ts`.
Every file here starts with a comment naming what it was adapted from.

## Quick start

```js
import { createEmbedder, takeFingerprint, openStore, createIngestor, createRetriever } from './knowledge/index.mjs'

const embedder = createEmbedder({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'nomic-embed-text:v1.5' })
const store = openStore({ path: 'data/knowledge.db' })

const check = store.bindEmbedder(await takeFingerprint(embedder))
// check.status: 'new' | 'same' | 'different'. On 'different', the owner decides:
//   store.confirmEmbedder()   keep the vectors, accept this embedder
//   store.resetForEmbedder()  remove everything, then ingest again

const ingest = createIngestor({ store, embedder })
await ingest.ingestFile('docs/water.md')          // { docId, status: 'added' | 'replaced' | 'unchanged', chunks }

const retriever = createRetriever({
  store,
  embedder,
  rewrite: async ({ question, messages }) => question, // optional: fold earlier turns into the query
  fallback: async ({ question }) => libraryPage(question), // optional: called when nothing survives
})
const { results, source, trace } = await retriever.retrieve('how long should I boil water?')
// source: 'knowledge' | 'fallback' | 'none'
```

## Files and API

| File | What it does |
|---|---|
| `embedder.mjs` | `createEmbedder({kind, baseUrl, model, apiKey?, dims?, timeoutMs=60000, batchSize=8, retries=2, prefixes='auto'})` → `{embed(texts, {role}), embedDocuments, embedQuery, warm, dims, model, prefixes}`. `kind: 'ollama'` posts `/api/embed` (`truncate: true`, `num_ctx: 8192`); `kind: 'openai'` posts `/v1/embeddings` (`encoding_format: 'float'`, optional bearer key). Errors: `EmbedError` (`status`, `code`: `TIMEOUT`, `ECONNREFUSED`, …), `DimensionError`. |
| `fingerprint.mjs` | `PROBE_TEXT`, `SAME_OUTPUT = 0.9999`, `takeFingerprint(embedder)` → `{model, dims, hash, vector, probe, takenAt}`, `compare(stored, current)` → `{status: 'same'\|'different', by, cosine, reason}`, `cosine`, `vectorHash`. |
| `text.mjs` | Fraymus' constants and helpers: token estimate (2 chars/token), word-boundary truncation, nomic prefixes, `extractKeywords`, `preprocessQuery` with `FRAYMUS_QUERY_EXPANSIONS`. |
| `html.mjs` | `extractHtml(html)` → `{title, structured, sections, text}`; `decodeEntities`. |
| `chunk.mjs` | `splitWindows(text, 3000, 300)`, `markdownSections(md)`, `sectionsOf(text, format)`, `chunkDocument(doc)` → chunks with `docId, index, title, source, section, sectionLevel, text, keywords`. |
| `store.mjs` | `openStore({path, quantile=0.99})` → `bindEmbedder`, `embedderStatus`, `confirmEmbedder`, `resetForEmbedder`, `assertUsable`, `replaceDocument(doc, chunks)`, `deleteDocument(id)`, `getDocument`, `listDocuments`, `searchDense(vec, {k})`, `search(vec, opts)`, `count`, `stats`, `close`. Pure parts: `quantize`, `dequantize`, `normalize`, `rerankResults`, `applyRelevanceFloor`, `applySourceDiversity`, `estimateSize`, `storageVerdict`. Errors: `EmbedderNotBoundError`, `EmbedderMismatchError`. |
| `retrieve.mjs` | `createRetriever({store, embedder, clock?, rewrite?, fallback?, topK=5, scoreThreshold=0.3, minFinalScore=0.62, expansions?})` → `{retrieve(question, {messages?}), state(), reset()}`. |
| `ingest.mjs` | `createIngestor({store, embedder, batchSize=8, onProgress?})` → `{ingestText({docId?, title?, source?, text, format}), ingestFile(path, {docId?, title?}), remove(docId)}`; `contentHash`. |
| `index.mjs` | Re-exports the above. |

### Chunking (from Fraymus)

- Windows of 1500 tokens × 2 characters per token = **3000 characters**, overlapping by 150 × 2 = **300
  characters** (Fraymus runs chonkie's `TokenChunker` with a character tokenizer). Each chunk plus the
  `search_document: ` prefix is held under 1600 estimated tokens.
- HTML and Markdown are first split into sections at h2/h3/h4 (`##`/`###`/`####`) when there are at least two real
  sections of 100+ characters (Fraymus' `hasStructuredHeadings`); "See also", "References", "External links",
  "Further reading", "Notes", "Bibliography" and "Navigation" sections are dropped. Otherwise the document is one block.
- Each chunk stores keywords (title and heading words first, then content words) for the rerank.

### Store and search

- Tables: `documents(id, title, source, content_hash, chunk_count, meta, created_at, updated_at)`,
  `chunks(id, doc_id, idx, section, section_level, text, keywords, q, scale, f32)`, `meta(key, value)`.
- Vectors are normalised, then quantised to int8 with a per-vector scale. The scale comes from **quantile clipping**
  (the idea of Qdrant's `quantile: 0.99` that `kb_memory.ts` configures): the bound is the 99th percentile of |x|,
  so a single outlier component does not waste the int8 range. Error: at most scale/2 per unclipped component.
- The int8 rows are also held in one `Int8Array` in memory (rebuilt from SQLite at open). Search is an **exact
  cosine scan** of the float query against every int8 row, then the best `limit × 3 × 2` are **re-scored with their
  float32 vectors read from SQLite** (Fraymus' `rescore: true, oversampling: 2`), rows under the 0.3 threshold drop,
  and the best `limit × 3` go through Fraymus' **keyword rerank**, the **relevance floor** and the **source diversity
  penalty** (0.85ⁿ), in that order.
- Why float32 on disk rather than dequantised int8 for the re-score: a cosine with the dequantised vector equals the
  int8 score (the scale cancels), so it could not fix any ordering error. The float32 rows cost 4 bytes per dimension
  on disk and nothing in memory; reading 30 of them takes well under a millisecond.
- `estimateSize({chunks, dims})` and `storageVerdict({chunks, dims, totalMemoryBytes})` (60 % of memory is the
  budget, as in `kb_memory.ts`); `store.stats()` reports actual counts and bytes.

### Retrieval time rules (from Fraymus)

- Warm the embedder (one tiny query), waiting at most **30 s**; then the search has **8 s**.
- A late search is dropped (it finishes in the background). **Two late searches in a row** start a **10-minute skip**
  (no document search); **one search in time resets** the count. A failed search counts as in time and is reported in
  `trace.error`.
- When nothing survives (empty store, skip, late, error, nothing above the floor), `fallback` is called and its
  result is returned with `source: 'fallback'`.
- State is in memory per retriever; `clock` (`now`, `setTimeout`, `clearTimeout`) is injectable.

### Embedder guard

A store records the fingerprint of the embedder that built it (the vector for Fraymus' probe sentence). Every
embedder must be bound before use. A fingerprint whose probe vector has cosine ≥ 0.9999 with the stored one is the
same embedder (a rebuilt copy of the same weights); anything else is refused for inserts and searches
(`EmbedderMismatchError`) until the owner calls `confirmEmbedder()` (keep vectors) or `resetForEmbedder()` (remove
everything and re-ingest). A different dimension can only be reset, not confirmed. Deleting documents always works.

## Limits

- **Search time** is linear in the number of chunks (exact scan, no graph index). Measured on this machine:
  20,000 chunks × 768 dims, median **≈ 21 ms** per search (int8 scan ≈ 20 ms of it) — see `tests/knowledge/perf.test.mjs`.
  Expect about 1 s per million chunks; beyond a few hundred thousand chunks an approximate index would be needed.
- **Memory**: about `dims + 60` bytes per chunk (≈ 16 MiB for 20,000 × 768), up to twice that while the array has
  growth room. **Disk**: about `5 × dims` bytes per chunk for vectors, plus text (82 MiB for the 20,000-chunk test).
- **Insert speed** is bound by SQLite writes: 20,000 chunks took about 20 s here (≈ 1 ms per chunk on this disk);
  embedding is normally the slower part.
- **One process per store file.** The in-memory index is built at open and kept in step with this process's writes;
  writes from another process are not seen until the store is reopened.
- Formats: `.txt`, `.md`, `.html`/`.htm` only. The HTML extractor is a tolerant scanner, not a full parser.
- The fake-embedder tests prove the mechanics, not retrieval quality with a real model; the 0.62 floor and 0.35 boost
  gate are Fraymus' values tuned for nomic-embed-text v1.5.

## What was not ported

- Qdrant and its HNSW graph (replaced by the SQLite store and an exact scan), the `active` flag and `collection`
  filters.
- PDF, DOCX, EPUB, image OCR and ZIM extraction (they need dependencies), and `embed_file_job.ts`' queue, cancellation,
  ZIM batch continuation, orphan and grouping logic.
- Choosing between the chat server and NOMAD's own AI container for embeddings (`embed_server.ts`), reading Ollama
  manifests and weight digests, and copying a model to another server (`host_ai.ts`, `host_ai_service.ts`): these
  manage Fraymus' Docker setup. The decisive check, identity by output on the probe sentence, is ported.
- The automatic `/api/embed` → `/v1/embeddings` fallback and backend probing: the caller states the `kind`.
- The model-based relevance judge, prompt and context budgeting, place lookup, and the rewrite model call itself
  (the `rewrite` hook takes its place); the GPU lock wait.

## Behaviour changed from Fraymus, and why

- **Per-vector int8 scale** (Qdrant computes the quantile per collection): each row is self-contained, so documents
  can be added and removed without re-quantising. Quantile kept at 0.99. Measured on Gaussian 768-d vectors it clips
  about 7 components (mean cosine to the original 0.9992) and int8-only top-10 overlap is 0.91; the float re-score
  brings it to 1.00 (`store.test.mjs`). `openStore({quantile: 1})` turns clipping off.
- **Exact scan instead of HNSW**: no recall loss, fast enough for an owner-sized collection (see Limits).
- **Heading boost for every document**: chunks carry their title and section heading, so the boost Fraymus applied
  only to ZIM articles also applies to uploads.
- **Markdown and HTML sections**: Fraymus treats `.md` uploads as plain text and has no HTML upload path; here they
  use the ZIM section rule. Section text keeps line breaks (Fraymus collapses all whitespace).
- **Stop words**: a built-in English list (Fraymus uses the `stopword` package), checked after punctuation is stripped
  (Fraymus checks before, so `the,` survived as `the`).
- **Retries on connection errors** (Fraymus' embed call has none apart from the context-length retry); timeouts and
  HTTP errors are still not retried.
- **Embedder guard enforced by the store**: Fraymus reports a different embedder to the user; here inserts and
  searches are refused until confirmed or re-indexed. Identity is by output only (Fraymus compares weight digests
  first).
- **Idempotent ingest by content hash**: Fraymus deduplicates jobs by file path. Here unchanged content costs no
  embedding calls, and a replacement is written in one transaction after all new chunks are embedded, so a failure
  leaves the old version searchable.
- **Retrieval state per retriever** (Fraymus keeps it static per process), and search errors are reported in the
  trace instead of only logged.
