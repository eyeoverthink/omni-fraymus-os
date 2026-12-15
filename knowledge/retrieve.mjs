// Behaviour adapted from Fraymus Ultimate admin/app/services/rag_pipeline_service.ts (buildPrompt, resolveRetrievalQuery) and admin/constants/ollama.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Retrieval with Fraymus' time rules:
// - Before each search the embedder is warmed (one tiny query), waiting at most 30 s, so that the limit below times
//   the search and not a model load on a one-model Ollama.
// - The search (query embedding + store search) then has 8 s. A late search is abandoned (it finishes in the
//   background and its result is dropped) and this question goes without documents.
// - Two late searches in a row start a 10-minute skip: no document search at all until it ends. One search in time
//   resets the count (a single late search, e.g. the first after a restart, is not a pattern).
// - A search that fails (embedder down, store refusing a different embedder) counts as in time and returns nothing;
//   the error is reported in the trace.
// Hooks supplied by the caller:
// - `rewrite({question, messages})` → string: query rewriting (Fraymus asks a model to fold in earlier turns). An
//   error or empty answer keeps the question as asked.
// - `fallback({question, query, reason})` → result(s) or null: called when nothing survives (empty store, skip,
//   late, error, nothing above the floor). The library search plugs in here.
// State (late count, skip deadline) is in memory, per retriever; the clock is injectable for tests.

import { preprocessQuery, extractKeywords, truncateToTokenLimit, estimateTokenCount, MAX_SAFE_TOKENS } from './text.mjs'

export const SEARCH_TIMEOUT_MS = 8_000
export const WARMUP_CAP_MS = 30_000
export const LATE_SEARCHES_BEFORE_BACKOFF = 2
export const SLOW_SEARCH_BACKOFF_MS = 10 * 60_000
export const RAG_DEFAULT_TOP_K = 5
export const RAG_DEFAULT_SCORE_THRESHOLD = 0.3
/** Fraymus' tuned relevance floor for nomic-embed-text ("Balanced"). Pass 0 to switch the floor off. */
export const RAG_MIN_FINAL_SCORE = 0.62

export const realClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
})

const LATE = Symbol('late')

/** Resolve with the promise's value, or with LATE when `ms` pass first on `clock`. */
function race(clock, promise, ms) {
  let timer
  const late = new Promise((resolve) => {
    timer = clock.setTimeout(() => resolve(LATE), ms)
  })
  return Promise.race([promise, late]).finally(() => clock.clearTimeout(timer))
}

const asList = (x) => (x == null ? [] : Array.isArray(x) ? x.filter(Boolean) : [x])

/**
 * @param {object} opts
 * @param {ReturnType<import('./store.mjs').openStore>} opts.store
 * @param {ReturnType<import('./embedder.mjs').createEmbedder>} opts.embedder
 * @param {{now():number, setTimeout(fn:Function, ms:number):any, clearTimeout(t:any):void}} [opts.clock]
 * @param {(a:{question:string, messages:any[]}) => Promise<string>|string} [opts.rewrite]
 * @param {(a:{question:string, query:string, reason:string}) => Promise<any>|any} [opts.fallback]
 */
export function createRetriever(opts = {}) {
  const {
    store,
    embedder,
    clock = realClock,
    searchTimeoutMs = SEARCH_TIMEOUT_MS,
    warmupCapMs = WARMUP_CAP_MS,
    lateBeforeBackoff = LATE_SEARCHES_BEFORE_BACKOFF,
    backoffMs = SLOW_SEARCH_BACKOFF_MS,
    rewrite = null,
    fallback = null,
    topK = RAG_DEFAULT_TOP_K,
    scoreThreshold = RAG_DEFAULT_SCORE_THRESHOLD,
    minFinalScore = RAG_MIN_FINAL_SCORE,
    expansions = undefined,
  } = opts
  if (!store || !embedder) throw new TypeError('store and embedder are required')

  const state = { lateStreak: 0, skipUntil: 0 }
  const queryPrefixTokens = estimateTokenCount(embedder.prefixes?.query ?? '')

  async function search(query, o) {
    const expanded = preprocessQuery(query, expansions)
    const keywords = extractKeywords(expanded)
    const text = truncateToTokenLimit(expanded, MAX_SAFE_TOKENS - queryPrefixTokens)
    const vector = await embedder.embedQuery(text)
    return store.search(vector, { ...o, queryText: query, keywords })
  }

  async function retrieve(question, call = {}) {
    question = String(question ?? '')
    const o = {
      limit: call.topK ?? topK,
      scoreThreshold: call.scoreThreshold ?? scoreThreshold,
      minFinalScore: call.minFinalScore ?? minFinalScore,
    }
    const trace = {
      question,
      query: null,
      didRewrite: false,
      skipped: false,
      timedOut: false,
      backoffStarted: false,
      error: null,
      reason: null,
      warmMs: 0,
      searchMs: 0,
    }
    let results = []
    let source = 'none'

    if (!question.trim()) trace.reason = 'no question'
    else if (store.count() === 0) trace.reason = 'empty store'
    else {
      let query = question
      if (rewrite) {
        try {
          const r = await rewrite({ question, messages: call.messages ?? [] })
          if (typeof r === 'string' && r.trim()) {
            query = r.trim()
            trace.didRewrite = true
          }
        } catch (err) {
          trace.rewriteError = err?.message ?? String(err)
        }
      }
      trace.query = query

      if (clock.now() < state.skipUntil) {
        trace.skipped = true
        trace.reason = 'searches were too slow recently'
      } else {
        const w0 = clock.now()
        if (typeof embedder.warm === 'function') {
          await race(
            clock,
            Promise.resolve()
              .then(() => embedder.warm())
              .catch(() => {}),
            warmupCapMs
          )
        }
        const s0 = clock.now()
        trace.warmMs = s0 - w0
        const got = await race(
          clock,
          search(query, o).then(
            (ok) => ({ ok }),
            (error) => ({ error })
          ),
          searchTimeoutMs
        )
        trace.searchMs = clock.now() - s0
        if (got === LATE) {
          trace.timedOut = true
          trace.reason = `search took over ${searchTimeoutMs} ms`
          state.lateStreak += 1
          if (state.lateStreak >= lateBeforeBackoff) {
            state.skipUntil = clock.now() + backoffMs
            state.lateStreak = 0
            trace.backoffStarted = true
          }
        } else {
          state.lateStreak = 0
          if (got.error) {
            trace.error = { name: got.error?.name ?? 'Error', message: got.error?.message ?? String(got.error) }
            trace.reason = 'search failed'
          } else {
            results = got.ok
            if (results.length) source = 'knowledge'
            else trace.reason = 'nothing relevant enough'
          }
        }
      }
    }

    if (results.length === 0 && fallback && question.trim()) {
      try {
        const fb = asList(await fallback({ question, query: trace.query ?? question, reason: trace.reason }))
        if (fb.length) {
          results = fb
          source = 'fallback'
        }
      } catch (err) {
        trace.fallbackError = err?.message ?? String(err)
      }
    }
    return { results, source, trace }
  }

  return {
    retrieve,
    /** Late count and skip deadline (ms on the retriever's clock; 0 = no skip). */
    state: () => ({ ...state, skipping: clock.now() < state.skipUntil }),
    reset: () => {
      state.lateStreak = 0
      state.skipUntil = 0
    },
  }
}
