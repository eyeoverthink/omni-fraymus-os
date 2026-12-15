// Test helper: writes real Mapbox Vector Tiles and PMTiles v3 archives, independently of library/pmtiles.mjs, so the
// reader is exercised against bytes laid out by the spec rather than by itself.
// PMTiles v3: github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md. MVT: github.com/mapbox/vector-tile-spec (v2).

import { gzipSync } from 'node:zlib'

/** Unsigned LEB128 varint. */
export const vint = (n) => {
  const o = []
  do {
    let b = n % 128
    n = Math.floor(n / 128)
    if (n) b |= 128
    o.push(b)
  } while (n)
  return o
}
export const zig = (n) => (n < 0 ? -2 * n - 1 : 2 * n)
/** A protobuf field: key, then (for length-delimited) the length, then the bytes. */
export const field = (f, wire, bytes) => [...vint(f * 8 + wire), ...(wire === 2 ? vint(bytes.length) : []), ...bytes]
export const str = (s) => [...Buffer.from(s, 'utf8')]

function encodeValue(v) {
  if (typeof v === 'string') return field(1, 2, str(v))
  if (typeof v === 'boolean') return field(7, 0, vint(v ? 1 : 0))
  if (Number.isInteger(v) && v >= 0) return field(5, 0, vint(v))
  const b = Buffer.alloc(8)
  b.writeDoubleLE(v)
  return [...vint(3 * 8 + 1), ...b]
}

/**
 * One MVT tile.
 * @param {{ name: string, extent?: number, features: { props: Record<string, string|number|boolean>, x: number, y: number }[] }[]} layers
 * @returns {Buffer} uncompressed tile bytes
 */
export function encodeTile(layers) {
  const out = []
  for (const L of layers) {
    const keys = []
    const values = []
    const idx = (arr, v) => {
      let i = arr.findIndex((x) => x === v)
      if (i < 0) i = arr.push(v) - 1
      return i
    }
    const feats = []
    for (const f of L.features) {
      const tags = []
      for (const [k, v] of Object.entries(f.props)) tags.push(...vint(idx(keys, k)), ...vint(idx(values, v)))
      // MoveTo with one point: command id 1, count 1 → (1 & 7) | (1 << 3) = 9
      const geom = [...vint(9), ...vint(zig(f.x)), ...vint(zig(f.y))]
      feats.push(field(2, 2, [...field(2, 2, tags), ...field(3, 0, vint(1)), ...field(4, 2, geom)]))
    }
    const layer = [
      ...field(15, 0, vint(2)),
      ...field(1, 2, str(L.name)),
      ...feats.flat(),
      ...keys.flatMap((k) => field(3, 2, str(k))),
      ...values.flatMap((v) => field(4, 2, encodeValue(v))),
      ...field(5, 0, vint(L.extent ?? 4096)),
    ]
    out.push(...field(3, 2, layer))
  }
  return Buffer.from(out)
}

/** Web Mercator tile coordinates (fractional) of a point. */
export function tileXY(lat, lon, z) {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return {
    x: ((lon + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  }
}

/** PMTiles tile id of z/x/y, written out from the spec (Hilbert curve order after all lower zooms). */
export function tileId(z, x, y) {
  let acc = 0
  for (let i = 0; i < z; i++) acc += 4 ** i
  const n = 2 ** z
  let d = 0
  for (let s = n / 2; s > 0; s = Math.floor(s / 2)) {
    const rx = (x & s) > 0 ? 1 : 0
    const ry = (y & s) > 0 ? 1 : 0
    d += s * s * ((3 * rx) ^ ry)
    // rotate the quadrant (Wikipedia "Hilbert curve", xy2d/rot)
    if (ry === 0) {
      if (rx === 1) {
        x = n - 1 - x
        y = n - 1 - y
      }
      ;[x, y] = [y, x]
    }
  }
  return acc + d
}

function serializeDirectory(entries) {
  const out = [...vint(entries.length)]
  let last = 0
  for (const e of entries) {
    out.push(...vint(e.tileId - last))
    last = e.tileId
  }
  for (const e of entries) out.push(...vint(e.runLength))
  for (const e of entries) out.push(...vint(e.length))
  entries.forEach((e, i) => {
    const contiguous = i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length
    out.push(...vint(contiguous ? 0 : e.offset + 1))
  })
  return Buffer.from(out)
}

/**
 * A complete PMTiles v3 archive.
 * @param {{ z: number, x: number, y: number, data: Buffer }[]} tiles  uncompressed MVT tiles
 * @param {{ bounds: { west: number, south: number, east: number, north: number }, minZoom?: number, maxZoom?: number,
 *           leaf?: boolean }} opts  leaf: put every entry in a leaf directory behind a one-entry root
 * @returns {Buffer}
 */
export function buildPmtiles(tiles, { bounds, minZoom = 0, maxZoom, leaf = false }) {
  const sorted = tiles.map((t) => ({ ...t, id: tileId(t.z, t.x, t.y) })).sort((a, b) => a.id - b.id)
  const blobs = []
  const entries = []
  let offset = 0
  for (const t of sorted) {
    const gz = gzipSync(t.data)
    entries.push({ tileId: t.id, runLength: 1, length: gz.length, offset })
    blobs.push(gz)
    offset += gz.length
  }
  const data = Buffer.concat(blobs)
  let root
  let leaves = Buffer.alloc(0)
  if (leaf) {
    leaves = gzipSync(serializeDirectory(entries))
    root = gzipSync(serializeDirectory([{ tileId: entries[0].tileId, runLength: 0, length: leaves.length, offset: 0 }]))
  } else root = gzipSync(serializeDirectory(entries))
  const metadata = gzipSync(Buffer.from('{"name":"fixture"}'))
  const h = Buffer.alloc(127)
  h.write('PMTiles', 0, 'latin1')
  h[7] = 3
  const rootOffset = 127
  const metaOffset = rootOffset + root.length
  const leafOffset = metaOffset + metadata.length
  const dataOffset = leafOffset + leaves.length
  const big = (v, o) => h.writeBigUInt64LE(BigInt(v), o)
  big(rootOffset, 8)
  big(root.length, 16)
  big(metaOffset, 24)
  big(metadata.length, 32)
  big(leafOffset, 40)
  big(leaves.length, 48)
  big(dataOffset, 56)
  big(data.length, 64)
  big(entries.length, 72)
  big(entries.length, 80)
  big(entries.length, 88)
  h[96] = 1 // clustered
  h[97] = 2 // internal compression: gzip
  h[98] = 2 // tile compression: gzip
  h[99] = 1 // tile type: MVT
  h[100] = minZoom
  h[101] = maxZoom ?? Math.max(...tiles.map((t) => t.z))
  const e7 = (v, o) => h.writeInt32LE(Math.round(v * 1e7), o)
  e7(bounds.west, 102)
  e7(bounds.south, 106)
  e7(bounds.east, 110)
  e7(bounds.north, 114)
  h[118] = h[101]
  e7((bounds.west + bounds.east) / 2, 119)
  e7((bounds.south + bounds.north) / 2, 123)
  return Buffer.concat([h, root, metadata, leaves, data])
}

/**
 * Tiles at zoom z holding the given places, each placed by its latitude and longitude.
 * @param {{ name: string, kind: string, lat: number, lon: number, layer?: string, props?: Record<string, any> }[]} places
 * @param {number} z
 * @returns {{ z: number, x: number, y: number, data: Buffer }[]}
 */
export function tilesFor(places, z) {
  const byTile = new Map()
  for (const p of places) {
    const t = tileXY(p.lat, p.lon, z)
    const x = Math.floor(t.x)
    const y = Math.floor(t.y)
    const k = `${x}/${y}`
    if (!byTile.has(k)) byTile.set(k, { x, y, layers: new Map() })
    const tile = byTile.get(k)
    const layer = p.layer ?? 'places'
    if (!tile.layers.has(layer)) tile.layers.set(layer, [])
    tile.layers.get(layer).push({
      props: { name: p.name, kind: p.kind, ...(p.props || {}) },
      x: Math.round((t.x - x) * 4096),
      y: Math.round((t.y - y) * 4096),
    })
  }
  return [...byTile.values()].map((t) => ({
    z,
    x: t.x,
    y: t.y,
    data: encodeTile([...t.layers].map(([name, features]) => ({ name, features }))),
  }))
}
