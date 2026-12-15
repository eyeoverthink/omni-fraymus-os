import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as knowledge from '../../knowledge/index.mjs'

test('index.mjs exports the public API', () => {
  for (const name of [
    'createEmbedder',
    'takeFingerprint',
    'compare',
    'chunkDocument',
    'openStore',
    'quantize',
    'dequantize',
    'estimateSize',
    'storageVerdict',
    'createRetriever',
    'createIngestor',
    'extractHtml',
  ]) {
    assert.equal(typeof knowledge[name], 'function', name)
  }
  assert.equal(knowledge.SAME_OUTPUT, 0.9999)
  assert.equal(knowledge.SEARCH_TIMEOUT_MS, 8000)
  assert.equal(knowledge.CHUNK_SIZE_CHARS, 3000)
})
