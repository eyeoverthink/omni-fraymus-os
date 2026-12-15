// Behaviour adapted from Fraymus Ultimate admin/app/services/rag_service.ts (embedAndStoreText, processAndEmbedFile) and admin/app/jobs/embed_file_job.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Ingest a document: read it (.txt, .md, .html), chunk it (chunk.mjs), embed the chunks in batches of 8 with the
// document prefix, and store them (store.mjs).
// Idempotent by content: the document's hash covers its text, its format and the chunking rules. Ingesting the same
// content again does nothing (no embedding calls); changed content replaces the old chunks in one transaction, and
// only after every new chunk has been embedded, so a failure part-way leaves the old version searchable.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { chunkDocument, sectionsOf, CHUNK_SIZE_CHARS, CHUNK_OVERLAP_CHARS } from './chunk.mjs'

export const EMBEDDING_BATCH_SIZE = 8
export const CHUNKER_VERSION = `fraymus-chars-${CHUNK_SIZE_CHARS}-${CHUNK_OVERLAP_CHARS}-v1`

export const FORMAT_BY_EXTENSION = Object.freeze({
  '.txt': 'text',
  '.text': 'text',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'html',
  '.htm': 'html',
})

export function contentHash(text, format = 'text') {
  return createHash('sha256').update(`${CHUNKER_VERSION}\0${format}\0${text}`).digest('hex')
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./store.mjs').openStore>} opts.store
 * @param {ReturnType<import('./embedder.mjs').createEmbedder>} opts.embedder
 * @param {number} [opts.batchSize]
 * @param {(p:{docId:string, done:number, total:number}) => void} [opts.onProgress]
 */
export function createIngestor({ store, embedder, batchSize = EMBEDDING_BATCH_SIZE, onProgress } = {}) {
  if (!store || !embedder) throw new TypeError('store and embedder are required')

  /**
   * @param {{docId?:string, title?:string, source?:string, text:string, format?:'text'|'markdown'|'html', meta?:object}} doc
   * @returns {Promise<{docId:string, status:'added'|'replaced'|'unchanged'|'removed'|'empty', chunks:number}>}
   */
  async function ingestText(doc) {
    const text = String(doc?.text ?? '').replace(/^﻿/, '')
    const format = doc.format ?? 'text'
    if (!['text', 'markdown', 'html'].includes(format)) throw new TypeError(`unknown format: ${format}`)
    store.assertUsable()
    const hash = contentHash(text, format)
    const docId = doc.docId ?? (doc.source ? `src:${doc.source}` : `sha:${hash.slice(0, 32)}`)
    const existing = store.getDocument(docId)
    if (existing && existing.content_hash === hash) {
      return { docId, status: 'unchanged', chunks: existing.chunk_count }
    }
    const parsed = sectionsOf(text, format, doc.title ?? '')
    const title = doc.title || parsed.title || ''
    const chunks = chunkDocument({ docId, title, source: doc.source ?? '', sections: parsed.sections })
    if (chunks.length === 0) {
      if (existing) {
        store.deleteDocument(docId)
        return { docId, status: 'removed', chunks: 0 }
      }
      return { docId, status: 'empty', chunks: 0 }
    }
    const vectors = []
    for (let i = 0; i < chunks.length; i += batchSize) {
      const batch = chunks.slice(i, i + batchSize)
      vectors.push(...(await embedder.embed(batch.map((c) => c.text), { role: 'document' })))
      onProgress?.({ docId, done: Math.min(i + batchSize, chunks.length), total: chunks.length })
    }
    store.replaceDocument(
      { id: docId, title, source: doc.source ?? '', contentHash: hash, meta: { ...(doc.meta ?? {}), format } },
      chunks.map((c, i) => ({
        index: c.index,
        text: c.text,
        section: c.section,
        sectionLevel: c.sectionLevel,
        keywords: c.keywords,
        vector: vectors[i],
      }))
    )
    return { docId, status: existing ? 'replaced' : 'added', chunks: chunks.length }
  }

  /** Ingest a .txt, .md or .html file. The document id defaults to "file:" + its absolute path. */
  async function ingestFile(path, { docId, title, meta, format } = {}) {
    const abs = resolve(path)
    const fmt = format ?? FORMAT_BY_EXTENSION[extname(abs).toLowerCase()]
    if (!fmt) throw new TypeError(`unsupported file type: ${extname(abs) || '(none)'} (use .txt, .md or .html)`)
    const text = await readFile(abs, 'utf8')
    const fallbackTitle = basename(abs, extname(abs))
    const parsedTitle = title ?? sectionsOf(text, fmt).title
    return ingestText({
      docId: docId ?? `file:${abs}`,
      title: parsedTitle || fallbackTitle,
      source: abs,
      text,
      format: fmt,
      meta,
    })
  }

  return {
    ingestText,
    ingestFile,
    /** Remove a document and its chunks. */
    remove: (docId) => store.deleteDocument(docId),
  }
}
