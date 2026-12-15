// The reader half of Fraymus Ultimate admin/tests/unit/places.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD),
// plus tests against a real PMTiles v3 file written to disk by tests/library/helpers/pmtiles_fixture.mjs.
import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { gzipSync } from 'node:zlib'
import { mkdir, rm, writeFile, open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  decodePoints,
  findEntry,
  openArchive,
  parseDirectory,
  parseHeader,
  zxyToTileId,
  lonLatToTile,
  tileToLonLat,
  decompress,
} from '../../library/index.mjs'
import { vint, zig, field, str, buildPmtiles, tilesFor, encodeTile, tileId } from './helpers/pmtiles_fixture.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const TMP = join(HERE, `.tmp-pmtiles-${process.pid}`)
before(() => mkdir(TMP, { recursive: true }))
after(() => rm(TMP, { recursive: true, force: true }))

test('tile ids follow the PMTiles spec and directories decode', () => {
  assert.equal(zxyToTileId(0, 0, 0), 0)
  assert.deepEqual(
    [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0],
    ].map(([x, y]) => zxyToTileId(1, x, y)),
    [1, 2, 3, 4]
  )
  // values from the PMTiles reference implementation's tests
  assert.equal(zxyToTileId(2, 0, 0), 5)
  assert.equal(zxyToTileId(3, 0, 0), 21)
  assert.equal(zxyToTileId(12, 3423, 1763), 19078479)
  // and the fixture writer's own spec-derived ids agree
  for (const [z, x, y] of [[5, 3, 17], [8, 125, 79], [14, 8000, 5000]]) assert.equal(zxyToTileId(z, x, y), tileId(z, x, y))
  assert.throws(() => zxyToTileId(1, 2, 0), /outside the world/)
  const d = parseDirectory(Buffer.from([...vint(2), ...vint(5), ...vint(1), ...vint(1), ...vint(3), ...vint(10), ...vint(7), ...vint(1), ...vint(0)]))
  assert.deepEqual(d, [
    { tileId: 5, runLength: 1, length: 10, offset: 0 },
    { tileId: 6, runLength: 3, length: 7, offset: 10 },
  ])
  assert.equal(findEntry(d, 8)?.offset, 10)
  assert.equal(findEntry(d, 9), null)
  assert.equal(findEntry(d, 4), null)
  assert.throws(() => parseDirectory(Buffer.from([2, 5])), /ends inside a number/)
  assert.throws(() => parseDirectory(Buffer.from([...vint(1000)])), /claims 1000 entries/)
})

test('an archive read by byte ranges gives a tile whose named points decode', async () => {
  const value = (s) => field(4, 2, field(1, 2, str(s)))
  const pt = field(2, 2, [...field(2, 2, [0, 0]), ...field(3, 0, [1]), ...field(4, 2, [...vint(9), ...vint(zig(2048)), ...vint(zig(1024))])])
  const layer = field(3, 2, [
    ...field(15, 0, [2]),
    ...field(1, 2, str('places')),
    ...pt,
    ...field(3, 2, str('name')),
    ...value('Old Town'),
    ...field(5, 0, vint(4096)),
  ])
  const tileBytes = gzipSync(Buffer.from(layer))
  const root = gzipSync(Buffer.from([...vint(1), ...vint(zxyToTileId(1, 1, 0)), ...vint(1), ...vint(tileBytes.length), ...vint(1)]))
  const h = Buffer.alloc(127)
  h.write('PMTiles', 0, 'latin1')
  h[7] = 3
  h.writeBigUInt64LE(BigInt(127), 8)
  h.writeBigUInt64LE(BigInt(root.length), 16)
  h.writeBigUInt64LE(BigInt(127 + root.length), 56)
  h[97] = 2
  h[98] = 2
  h[100] = 0
  h[101] = 1
  const file = Buffer.concat([h, root, tileBytes])
  const a = openArchive(async (o, l) => file.subarray(o, o + l))
  const raw = await a.tile(1, 1, 0)
  assert.ok(raw)
  const L = decodePoints(raw, ['places'])
  assert.equal(L.places.points[0].props.name, 'Old Town')
  assert.deepEqual([L.places.points[0].x, L.places.points[0].y], [2048, 1024])
  assert.equal(await a.tile(1, 0, 0), null)
  assert.equal(await a.tile(2, 0, 0), null, 'above the max zoom')
})

const PLACES = [
  { name: 'Edinburgh', kind: 'locality', lat: 55.9533, lon: -3.1883 },
  { name: 'Old Town', kind: 'neighbourhood', lat: 55.9486, lon: -3.1925, props: { population: 20000, capital: false } },
  { name: 'Edinburgh Castle', kind: 'castle', lat: 55.9486, lon: -3.1999, layer: 'pois', props: { 'name:en': 'Edinburgh Castle', height: 130.5 } },
  { name: 'Glasgow', kind: 'locality', lat: 55.8642, lon: -4.2518 },
]

test('a real PMTiles v3 file on disk: header, root directory, gzip tiles, MVT layers and properties', async () => {
  const tiles = tilesFor(PLACES, 8)
  assert.equal(tiles.length, 2, 'Edinburgh and Glasgow fall in different zoom-8 tiles')
  const bytes = buildPmtiles(tiles, { bounds: { west: -5, south: 55, east: -2, north: 57 }, minZoom: 0, maxZoom: 8 })
  const path = join(TMP, 'scotland.pmtiles')
  await writeFile(path, bytes)
  const fh = await open(path, 'r')
  try {
    const reads = []
    const a = openArchive(async (offset, length) => {
      reads.push([offset, length])
      const buf = Buffer.alloc(length)
      const { bytesRead } = await fh.read(buf, 0, length, offset)
      return buf.subarray(0, bytesRead)
    })
    const h = await a.header()
    assert.equal(h.minZoom, 0)
    assert.equal(h.maxZoom, 8)
    assert.deepEqual(h.bounds, { west: -5, south: 55, east: -2, north: 57 })
    assert.equal(h.internalCompression, 2)
    assert.equal(h.tileCompression, 2)

    const ed = lonLatToTile(-3.1883, 55.9533, 8)
    const raw = await a.tile(8, Math.floor(ed.x), Math.floor(ed.y))
    assert.ok(raw, 'the Edinburgh tile is found')
    const layers = decodePoints(raw, ['places', 'pois'])
    assert.deepEqual(Object.keys(layers).sort(), ['places', 'pois'])
    const old = layers.places.points.find((p) => p.props.name === 'Old Town')
    assert.equal(old.props.kind, 'neighbourhood')
    assert.equal(old.props.population, 20000)
    assert.equal(old.props.capital, false)
    const ll = tileToLonLat(Math.floor(ed.x) + old.x / 4096, Math.floor(ed.y) + old.y / 4096, 8)
    assert.ok(Math.abs(ll.lat - 55.9486) < 0.001 && Math.abs(ll.lon + 3.1925) < 0.001, JSON.stringify(ll))
    const castle = layers.pois.points[0]
    assert.equal(castle.props['name:en'], 'Edinburgh Castle')
    assert.equal(castle.props.height, 130.5)
    assert.deepEqual(Object.keys(decodePoints(raw, ['pois'])), ['pois'], 'only the asked-for layers')

    const gl = lonLatToTile(-4.2518, 55.8642, 8)
    const graw = await a.tile(8, Math.floor(gl.x), Math.floor(gl.y))
    assert.equal(decodePoints(graw, ['places']).places.points[0].props.name, 'Glasgow')
    assert.equal(await a.tile(8, 0, 0), null, 'a tile not in the archive')

    // the root directory is read once and cached
    const rootReads = reads.filter(([o]) => o === 127).length
    assert.equal(rootReads, 1)
  } finally {
    await fh.close()
  }
})

test('a leaf directory behind the root is followed', async () => {
  const bytes = buildPmtiles(tilesFor(PLACES, 8), { bounds: { west: -5, south: 55, east: -2, north: 57 }, maxZoom: 8, leaf: true })
  const a = openArchive(async (o, l) => bytes.subarray(o, o + l))
  const ed = lonLatToTile(-3.1883, 55.9533, 8)
  const raw = await a.tile(8, Math.floor(ed.x), Math.floor(ed.y))
  assert.ok(raw)
  assert.ok(decodePoints(raw, ['places']).places.points.some((p) => p.props.name === 'Edinburgh'))
})

test('broken input fails with a clear error', async () => {
  assert.throws(() => parseHeader(Buffer.from('not a pmtiles file at all')), /not a PMTiles archive/)
  const v2 = Buffer.alloc(127)
  v2.write('PMTiles', 0, 'latin1')
  v2[7] = 2
  assert.throws(() => parseHeader(v2), /version 2 is not supported/)
  assert.throws(() => decompress(Buffer.from([1, 2, 3]), 3), /compression 3 is not supported/)
  assert.deepEqual(decompress(Buffer.from([1, 2]), 1), Buffer.from([1, 2]))
  // a truncated file: the reader says so instead of decoding zeros
  const bytes = buildPmtiles(tilesFor(PLACES, 8), { bounds: { west: -5, south: 55, east: -2, north: 57 }, maxZoom: 8 })
  const short = bytes.subarray(0, bytes.length - 20)
  const a = openArchive(async (o, l) => short.subarray(o, o + l))
  const ed = lonLatToTile(-3.1883, 55.9533, 8)
  const gl = lonLatToTile(-4.2518, 55.8642, 8)
  // the last tile in the file is the one cut short; which one that is depends on Hilbert order
  const results = await Promise.allSettled([
    a.tile(8, Math.floor(ed.x), Math.floor(ed.y)),
    a.tile(8, Math.floor(gl.x), Math.floor(gl.y)),
  ])
  assert.ok(results.some((r) => r.status === 'rejected' && /ends early/.test(r.reason.message)))
  // a tile cut inside a field
  const tile = encodeTile([{ name: 'places', features: [{ props: { name: 'A' }, x: 1, y: 2 }] }])
  assert.throws(() => decodePoints(tile.subarray(0, tile.length - 3), ['places']), /tile ends/)
})
