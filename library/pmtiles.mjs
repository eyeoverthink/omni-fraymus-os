// Adapted from Fraymus Ultimate admin/app/utils/pmtiles.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// A dependency-free PMTiles v3 + Mapbox Vector Tile reader, so place names can be read out of offline maps. Reads only
// the byte ranges it needs through a `readRange(offset, length)` callback; the caller opens the file. Pure apart from
// that callback.
//
// PMTiles v3: github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md. MVT: github.com/mapbox/vector-tile-spec (v2).

import { gunzipSync, inflateSync } from 'node:zlib'

// A directory or tile bigger than this is not something a place lookup should pull into memory.
export const MAX_READ_BYTES = 32 * 1024 * 1024
const MAX_INFLATED_BYTES = 64 * 1024 * 1024

/**
 * @typedef {object} Header
 * @property {number} rootOffset
 * @property {number} rootLength
 * @property {number} leafOffset
 * @property {number} dataOffset
 * @property {number} internalCompression  0 unknown, 1 none, 2 gzip, 3 brotli, 4 zstd
 * @property {number} tileCompression
 * @property {number} minZoom
 * @property {number} maxZoom
 * @property {{ west: number, south: number, east: number, north: number }} bounds
 */

const u64 = (b, o) => Number(b.readBigUInt64LE(o))

/**
 * The fixed 127-byte header.
 * @param {Buffer} b
 * @returns {Header}
 */
export function parseHeader(b) {
  if (!b || b.length < 127 || b.toString('latin1', 0, 7) !== 'PMTiles') throw new Error('not a PMTiles archive')
  if (b[7] !== 3) throw new Error(`PMTiles version ${b[7]} is not supported (3 is)`)
  const e7 = (o) => b.readInt32LE(o) / 1e7
  return {
    rootOffset: u64(b, 8),
    rootLength: u64(b, 16),
    leafOffset: u64(b, 40),
    dataOffset: u64(b, 56),
    internalCompression: b[97],
    tileCompression: b[98],
    minZoom: b[100],
    maxZoom: b[101],
    bounds: { west: e7(102), south: e7(106), east: e7(110), north: e7(114) },
  }
}

/** Undo a directory's or tile's compression. Only none and gzip, as Fraymus; output capped against zip bombs. */
export function decompress(buf, kind) {
  if (kind === 0 || kind === 1) return buf
  if (kind === 2) {
    const opts = { maxOutputLength: MAX_INFLATED_BYTES }
    return buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, opts) : inflateSync(buf, opts)
  }
  throw new Error(`compression ${kind} is not supported (gzip is)`)
}

/** @typedef {{ tileId: number, runLength: number, length: number, offset: number }} Entry */

/**
 * A decompressed directory: entry count, then tile id deltas, run lengths, lengths and offsets as varint columns.
 * An offset of 0 after the first entry means "right after the previous entry".
 * @param {Buffer} buf
 * @returns {Entry[]}
 */
export function parseDirectory(buf) {
  let pos = 0
  const next = () => {
    let v = 0
    let shift = 0
    let byte
    do {
      byte = buf[pos++]
      if (byte === undefined) throw new Error('directory ends inside a number')
      if (shift > 63) throw new Error('directory number is too long')
      v += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return v
  }
  const n = next()
  // every entry needs at least four bytes; a larger count is a corrupt directory, not a reason to allocate
  if (n > buf.length) throw new Error(`directory claims ${n} entries in ${buf.length} bytes`)
  const e = Array.from({ length: n }, () => ({ tileId: 0, runLength: 0, length: 0, offset: 0 }))
  let id = 0
  for (const x of e) {
    id += next()
    x.tileId = id
  }
  for (const x of e) x.runLength = next()
  for (const x of e) x.length = next()
  e.forEach((x, i) => {
    const v = next()
    x.offset = v === 0 && i > 0 ? e[i - 1].offset + e[i - 1].length : v - 1
  })
  return e
}

/**
 * Hilbert tile id: all lower zooms first, then the Hilbert index of (x, y) at z.
 * @param {number} z
 * @param {number} x
 * @param {number} y
 */
export function zxyToTileId(z, x, y) {
  if (!Number.isInteger(z) || z < 0 || z > 26) throw new Error(`zoom ${z} is not supported`)
  const n = 2 ** z
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n)
    throw new Error(`tile ${z}/${x}/${y} is outside the world`)
  const acc = (4 ** z - 1) / 3
  let d = 0
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (x & s) > 0 ? 1 : 0
    const ry = (y & s) > 0 ? 1 : 0
    d += s * s * ((3 * rx) ^ ry)
    if (ry === 0) {
      if (rx === 1) {
        x = n - 1 - x
        y = n - 1 - y
      }
      const t = x
      x = y
      y = t
    }
  }
  return acc + d
}

/**
 * The entry covering a tile id: an exact match, or the run that contains it, or a leaf pointer (runLength 0)
 * before it. Null when none.
 * @param {Entry[]} entries  sorted by tileId
 * @param {number} tileId
 * @returns {Entry | null}
 */
export function findEntry(entries, tileId) {
  let lo = 0
  let hi = entries.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const c = entries[mid].tileId
    if (c === tileId) return entries[mid]
    if (c < tileId) lo = mid + 1
    else hi = mid - 1
  }
  if (hi >= 0) {
    const e = entries[hi]
    if (e.runLength === 0 || tileId - e.tileId < e.runLength) return e
  }
  return null
}

/**
 * An archive behind a byte-range reader, with a directory cache.
 * @param {(offset: number, length: number) => Promise<Buffer>} readRange
 * @returns {{ header: () => Promise<Header>, tile: (z: number, x: number, y: number) => Promise<Buffer | null> }}
 */
export function openArchive(readRange) {
  let header = null
  const dirs = new Map()
  const read = async (offset, length) => {
    if (length > MAX_READ_BYTES) throw new Error(`a ${length}-byte read is over the ${MAX_READ_BYTES}-byte limit`)
    const b = await readRange(offset, length)
    if (b.length < length) throw new Error(`the archive ends early (wanted ${length} bytes at ${offset}, got ${b.length})`)
    return b
  }
  // a file shorter than the header is simply not an archive; parseHeader says so
  const getHeader = () => (header ??= readRange(0, 127).then(parseHeader))
  const dir = async (offset, length) => {
    const k = `${offset}:${length}`
    if (!dirs.has(k)) {
      const h = await getHeader()
      const p = read(offset, length).then((b) => parseDirectory(decompress(b, h.internalCompression)))
      // a failed read must not stay cached as a rejected promise forever
      p.catch(() => dirs.delete(k))
      dirs.set(k, p)
    }
    return dirs.get(k)
  }
  async function tile(z, x, y) {
    const h = await getHeader()
    if (z < h.minZoom || z > h.maxZoom) return null
    const id = zxyToTileId(z, x, y)
    let entries = await dir(h.rootOffset, h.rootLength)
    // the spec allows a root and up to three levels of leaves
    for (let depth = 0; depth < 4; depth++) {
      const e = findEntry(entries, id)
      if (!e) return null
      if (e.runLength === 0) {
        entries = await dir(h.leafOffset + e.offset, e.length)
        continue
      }
      return decompress(await read(h.dataOffset + e.offset, e.length), h.tileCompression)
    }
    return null
  }
  return { header: getHeader, tile }
}

// ── Mapbox Vector Tile: only what place names need (layers, point features, string/number properties) ──────────

function reader(buf, start = 0, end = buf.length) {
  let pos = start
  const varint = () => {
    let v = 0
    let shift = 0
    let b
    do {
      if (pos >= end) throw new Error('tile ends inside a number')
      b = buf[pos++]
      v += (b & 0x7f) * 2 ** shift
      shift += 7
    } while (b & 0x80)
    return v
  }
  const need = (n) => {
    if (pos + n > end) throw new Error('tile ends inside a field')
  }
  return {
    more: () => pos < end,
    tag: () => {
      const t = varint()
      return { field: Math.floor(t / 8), wire: t & 7 }
    },
    varint,
    bytes: () => {
      const n = varint()
      need(n)
      const s = pos
      pos += n
      return [s, s + n]
    },
    fixed32: () => {
      need(4)
      const v = buf.readFloatLE(pos)
      pos += 4
      return v
    },
    fixed64: () => {
      need(8)
      const v = buf.readDoubleLE(pos)
      pos += 8
      return v
    },
    skip: (wire) => {
      if (wire === 0) varint()
      else if (wire === 1) (need(8), (pos += 8))
      else if (wire === 2) {
        const n = varint()
        need(n)
        pos += n
      } else if (wire === 5) (need(4), (pos += 4))
      else throw new Error(`unknown wire type ${wire}`)
    },
  }
}

/** Zigzag decode (MVT parameter integers and sint values). */
const zz = (n) => (n % 2 === 1 ? -(n + 1) / 2 : n / 2)
const packed = (buf, [s, e]) => {
  const r = reader(buf, s, e)
  const out = []
  while (r.more()) out.push(r.varint())
  return out
}
function value(buf, [s, e]) {
  const r = reader(buf, s, e)
  let v = null
  while (r.more()) {
    const { field, wire } = r.tag()
    if (field === 1) {
      const [a, b] = r.bytes()
      v = buf.toString('utf8', a, b)
    } else if (field === 2) v = r.fixed32()
    else if (field === 3) v = r.fixed64()
    else if (field === 4 || field === 5) v = r.varint()
    else if (field === 6) v = zz(r.varint())
    else if (field === 7) v = !!r.varint()
    else r.skip(wire)
  }
  return v
}

/** @typedef {{ props: Record<string, string | number | boolean | null>, x: number, y: number }} Point */

/**
 * Point features of the named layers: their properties and position in tile units (0..extent). Only the first point
 * of a feature is read (place labels are single points).
 * @param {Buffer} buf  a decompressed MVT tile
 * @param {string[]} only  layer names to read
 * @returns {Record<string, { extent: number, points: Point[] }>}
 */
export function decodePoints(buf, only) {
  const layers = {}
  const r = reader(buf)
  while (r.more()) {
    const { field, wire } = r.tag()
    if (field !== 3) {
      r.skip(wire)
      continue
    }
    const [ls, le] = r.bytes()
    const l = reader(buf, ls, le)
    let name = ''
    let extent = 4096
    const keys = []
    const values = []
    const feats = []
    while (l.more()) {
      const t = l.tag()
      if (t.field === 1) {
        const [a, b] = l.bytes()
        name = buf.toString('utf8', a, b)
      } else if (t.field === 2) feats.push(l.bytes())
      else if (t.field === 3) {
        const [a, b] = l.bytes()
        keys.push(buf.toString('utf8', a, b))
      } else if (t.field === 4) values.push(l.bytes())
      else if (t.field === 5) extent = l.varint()
      else l.skip(t.wire)
    }
    if (!only.includes(name)) continue
    const vals = values.map((v) => value(buf, v))
    const points = []
    for (const [fs, fe] of feats) {
      const f = reader(buf, fs, fe)
      let type = 0
      let tags = []
      let geom = []
      while (f.more()) {
        const t = f.tag()
        if (t.field === 2) tags = packed(buf, f.bytes())
        else if (t.field === 3) type = f.varint()
        else if (t.field === 4) geom = packed(buf, f.bytes())
        else f.skip(t.wire)
      }
      // type 1 is POINT; the geometry starts with MoveTo (command 1)
      if (type !== 1 || geom.length < 3 || (geom[0] & 7) !== 1) continue
      const props = {}
      for (let k = 0; k + 1 < tags.length; k += 2) {
        const key = keys[tags[k]]
        if (key !== undefined && tags[k + 1] < vals.length) props[key] = vals[tags[k + 1]]
      }
      points.push({ props, x: zz(geom[1]), y: zz(geom[2]) })
    }
    layers[name] = { extent: extent || 4096, points }
  }
  return layers
}

/** Web Mercator: a longitude/latitude as fractional tile coordinates at zoom z. */
export const lonLatToTile = (lon, lat, z) => {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return {
    x: ((lon + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  }
}

/** Fractional tile coordinates at zoom z back to longitude/latitude. */
export const tileToLonLat = (x, y, z) => {
  const n = 2 ** z
  return {
    lon: (x / n) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI,
  }
}
