// Adapted from Fraymus Ultimate admin/app/utils/places.ts and admin/app/services/place_lookup_service.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
//
// Place answers from offline maps: which questions are about a place, which names to look up, how a found place is
// matched and described, and the lookup itself. Lookup order for a name: (1) with "near Y", the map's own names
// around Y (finds peaks, parks, neighbourhoods); (2) towns on every installed map (zoom 8, read once and kept);
// (3) the encyclopedia article's coordinates (`<span class="geo">`) through the Kiwix client. Nothing leaves the
// machine. The matching rules were set by live mistakes in Fraymus (an organisation matched as a neighbourhood;
// roads km away listed).

import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { decodePoints, lonLatToTile, openArchive, tileToLonLat } from './pmtiles.mjs'

/** @typedef {{ kind: 'where' | 'distance' | 'around', name: string, near: string | null }} PlaceAsk */
/** @typedef {{ name: string, kind: string, lat: number, lon: number }} NamedPlace */

const clean = (s) =>
  s
    .replace(/[?!.]+$/g, '')
    .replace(/^(the|a|an)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * The place a question asks about, or null. Recognised shapes:
 * "where is X [in|near Y]", "how far is X from Y", "distance (from|between) X (to|and) Y",
 * "what is (around|near) X", "what's near X", "directions to X from Y". Pure.
 * @param {string} question
 * @returns {PlaceAsk | null}
 */
export function parsePlaceQuestion(question) {
  const q = String(question || '').trim()
  if (q.length < 6 || q.length > 300) return null
  let m = q.match(/\bhow far (?:is|are)\s+(.+?)\s+from\s+(.+?)\s*(?:\?|,|$|\band\b)/i)
  if (m) return { kind: 'distance', name: clean(m[1]), near: clean(m[2]) }
  m = q.match(/\bdistance\s+(?:from|between)\s+(.+?)\s+(?:to|and)\s+(.+?)\s*(?:\?|$)/i)
  if (m) return { kind: 'distance', name: clean(m[2]), near: clean(m[1]) }
  m = q.match(/\bdirections?\s+to\s+(.+?)\s+from\s+(.+?)\s*(?:\?|$)/i)
  if (m) return { kind: 'distance', name: clean(m[1]), near: clean(m[2]) }
  m = q.match(/\bwhat(?:'s|\s+is|\s+are)?\s+(?:around|near|close to|nearby)\s+(.+?)\s*(?:\?|$)/i)
  if (m) {
    // "what's around Old Town near Edinburgh": the place, then where to look for it
    const parts = m[1].match(/^(.+?)\s+(?:in|near|by)\s+(.+)$/i)
    return parts
      ? { kind: 'around', name: clean(parts[1]), near: clean(parts[2]) }
      : { kind: 'around', name: clean(m[1]), near: null }
  }
  m = q.match(/\bwhere(?:'s|\s+is|\s+are)\s+(.+?)(?:\s+(?:in|near|by)\s+(.+?))?\s*(?:\?|$)/i)
  if (m) {
    const name = clean(m[1])
    // "where is the nearest hospital" is a search, not a named place
    if (/^(nearest|closest|a|an|some|my|our|your|it|this|that)\b/i.test(name)) return null
    return { kind: 'where', name, near: m[2] ? clean(m[2]) : null }
  }
  return null
}

/** Names compared: lower case, no accents, no "the", no punctuation. Pure. */
export const normName = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bthe\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * A name among the map's names: the same; or (two words or more) a map name that adds words to it
 * ("Princes Street Gardens" ⇐ "West Princes Street Gardens"). Words are compared whole. Pure.
 * @template {{ name: string }} T
 * @param {string} name
 * @param {T[]} names
 * @returns {T | null}
 */
export function matchName(name, names) {
  const n = normName(name)
  if (!n) return null
  const exact = names.find((m) => normName(m.name) === n)
  if (exact) return exact
  if (n.split(' ').length < 2) return null
  return (
    names.find((m) => {
      const mn = normName(m.name)
      return mn.split(' ').length >= 2 && ` ${mn} `.includes(` ${n} `)
    }) || null
  )
}

const EARTH_KM = 6371.0088
const rad = (d) => (d * Math.PI) / 180

/** Great-circle distance in km (haversine). Pure. */
export function haversineKm(a, b) {
  const dLat = rad(b.lat - a.lat)
  const dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Initial great-circle bearing from a to b, degrees clockwise from north (0..360). Pure. */
export function bearingDegrees(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat))
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon))
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW']

/**
 * Distance and compass direction from a to b, e.g. { km: 7.7, text: "7.7 km S" }; under 50 m is { km: 0, text: "here" }.
 * Pure.
 */
export function bearing(a, b) {
  const km = haversineKm(a, b)
  if (km < 0.05) return { km: 0, text: 'here' }
  const deg = bearingDegrees(a, b)
  return { km: Math.round(km * 10) / 10, text: `${km.toFixed(1)} km ${DIRS[Math.round(deg / 22.5) % 16]}` }
}

const KIND_WORDS = {
  locality: 'town',
  neighbourhood: 'neighbourhood',
  macrohood: 'district',
  peak: 'peak',
  park: 'park',
  attraction: 'landmark',
  castle: 'castle',
  station: 'station',
}

/**
 * Kinds worth naming as "nearby": places people navigate by. Unfiltered, Fraymus' list around Bell Rock was car parks,
 * hotels and a hardware shop.
 */
export const LANDMARK_KINDS = new Set([
  'locality', 'neighbourhood', 'macrohood', 'hamlet', 'village', 'suburb', 'peak', 'volcano', 'park',
  'nature_reserve', 'national_park', 'attraction', 'castle', 'monument', 'memorial', 'museum', 'viewpoint', 'beach',
  'station', 'aerodrome', 'airport', 'hospital', 'university', 'stadium', 'lighthouse', 'ruins',
  'archaeological_site', 'place_of_worship', 'cathedral', 'church', 'water', 'lake', 'bay', 'cape', 'island',
  'waterfall', 'garden', 'zoo', 'theatre',
])
const kindWord = (k) => KIND_WORDS[k] || String(k).replace(/_/g, ' ')

/** How far "nearby" reaches. */
export const NEARBY_KM = 5

/**
 * What the assistant is given about a found place, in plain sentences it can quote: where it is, how far and which
 * way from the "from" place, and up to eight landmarks within 5 km, nearest first. Pure.
 * @param {NamedPlace & { source: string }} found
 * @param {{ name: string, lat: number, lon: number } | null} from
 * @param {NamedPlace[]} nearby
 * @returns {string}
 */
export function describePlace(found, from, nearby) {
  const lines = [
    `${found.name} is a ${kindWord(found.kind)} at latitude ${found.lat.toFixed(5)}, longitude ${found.lon.toFixed(5)} (${found.source}).`,
  ]
  if (from) {
    const b = bearing(from, found)
    lines.push(
      b.km === 0
        ? `It is at ${from.name}.`
        : `It is ${b.text} of ${from.name} (straight-line distance; roads are longer).`
    )
  }
  const near = nearby
    .filter((p) => normName(p.name) !== normName(found.name) && LANDMARK_KINDS.has(p.kind))
    .map((p) => ({ p, b: bearing(found, p) }))
    .filter((x) => x.b.km > 0 && x.b.km <= NEARBY_KM)
    .sort((a, b) => a.b.km - b.b.km)
    .slice(0, 8)
  if (near.length)
    lines.push(`Named places nearby: ${near.map((x) => `${x.p.name} (${kindWord(x.p.kind)}, ${x.b.text})`).join('; ')}.`)
  return lines.join(' ')
}

// ── the lookup (place_lookup_service.ts) ─────────────────────────────────────────────────────────────────────────

const TOWN_ZOOM = 8
const MAX_TILES = 64
const MAX_TOWN_TILES = 400
// lower is preferred when two features share a name
const RANK = { locality: 1, neighbourhood: 2, macrohood: 2, peak: 2, castle: 2, attraction: 3, park: 3 }

/**
 * @typedef {object} PlaceChunk  the cited chunk shape Fraymus' chat pipeline takes (same as the library's)
 * @property {string} text    describePlace()'s sentences
 * @property {number} score   always 0.9
 * @property {{ article_title: string, archive_title: string, source: string, origin: 'places' }} metadata
 *           article_title: the found place's name; archive_title: "<name> — offline map (Protomaps © OpenStreetMap
 *           contributors)"; source: "place:<normalised name>"
 */

/**
 * A place lookup over the .pmtiles files in a folder, with an optional library for encyclopedia coordinates.
 * @param {{ mapsDir: string, library?: { coords: (name: string) => Promise<{ title: string, lat: number, lon: number,
 *           book: string } | null> } | null, log?: (msg: string) => void }} options
 */
export function createPlaceLookup({ mapsDir, library = null, log = () => {} }) {
  let archives = null
  const handles = []
  const towns = new Map()

  function loadArchives() {
    archives ??= (async () => {
      let files = []
      try {
        files = (await readdir(mapsDir)).filter((f) => f.endsWith('.pmtiles')).sort()
      } catch {
        return []
      }
      const out = []
      for (const name of files) {
        let fh = null
        try {
          fh = await open(join(mapsDir, name), 'r')
          const file = fh
          const a = openArchive(async (offset, length) => {
            const buf = Buffer.alloc(length)
            const { bytesRead } = await file.read(buf, 0, length, offset)
            return buf.subarray(0, bytesRead)
          })
          out.push({ name, header: await a.header(), tile: a.tile })
          handles.push(fh)
        } catch (error) {
          await fh?.close().catch(() => {})
          log(`[places] ${name}: ${error?.message || error}`)
        }
      }
      return out
    })()
    return archives
  }

  /** The most specific installed map holding a point (a detailed one before the world basemap). */
  async function archiveFor(lat, lon) {
    const list = await loadArchives()
    const holds = (a) =>
      lon >= a.header.bounds.west && lon <= a.header.bounds.east && lat >= a.header.bounds.south && lat <= a.header.bounds.north
    const area = (a) => (a.header.bounds.east - a.header.bounds.west) * (a.header.bounds.north - a.header.bounds.south)
    return (
      list
        .filter(holds)
        .sort((a, b) => Number(b.header.maxZoom >= 10) - Number(a.header.maxZoom >= 10) || area(a) - area(b))[0] || null
    )
  }

  async function pointsIn(a, z, x0, x1, y0, y1) {
    const out = new Map()
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const raw = await a.tile(z, x, y)
        if (!raw) continue
        const layers = decodePoints(raw, ['places', 'pois'])
        for (const L of Object.values(layers))
          for (const p of L.points) {
            const name = p.props['name:en'] || p.props.name
            if (!name) continue
            const ll = tileToLonLat(x + p.x / L.extent, y + p.y / L.extent, z)
            const kind = String(p.props.kind || 'place')
            const rank = RANK[kind] ?? 5
            const key = normName(String(name))
            const prev = out.get(key)
            if (!prev || rank < prev.rank) out.set(key, { name: String(name), kind, lat: ll.lat, lon: ll.lon, rank })
          }
      }
    return [...out.values()].sort((p, q) => p.rank - q.rank).map(({ rank: _rank, ...p }) => p)
  }

  // tile rows and columns of a box around a point, clamped to the world
  function tileBox(lonW, latN, lonE, latS, z) {
    const n = 2 ** z
    const clampLat = (v) => Math.max(-85.0511, Math.min(85.0511, v))
    const p0 = lonLatToTile(Math.max(-180, lonW), clampLat(latN), z)
    const p1 = lonLatToTile(Math.min(180, lonE), clampLat(latS), z)
    const c = (v) => Math.max(0, Math.min(n - 1, Math.floor(v)))
    return [c(p0.x), c(p1.x), c(p0.y), c(p1.y)]
  }

  /**
   * Named places within roughly `radiusKm` of a point, at the most detailed zoom (14 down to 7) whose box stays
   * within 64 tiles. Null when no installed map holds the point.
   * @returns {Promise<{ names: NamedPlace[], archive: string } | null>}
   */
  async function namesAround(c, radiusKm) {
    const a = await archiveFor(c.lat, c.lon)
    if (!a) return null
    const dLat = radiusKm / 111.32
    const dLon = radiusKm / (111.32 * Math.max(0.01, Math.cos((c.lat * Math.PI) / 180)))
    for (let z = Math.min(14, a.header.maxZoom); z >= Math.max(7, a.header.minZoom); z--) {
      const [x0, x1, y0, y1] = tileBox(c.lon - dLon, c.lat + dLat, c.lon + dLon, c.lat - dLat, z)
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_TILES) continue
      return { names: await pointsIn(a, z, x0, x1, y0, y1), archive: a.name }
    }
    return null
  }

  function townsOf(a) {
    if (!towns.has(a.name)) {
      towns.set(
        a.name,
        (async () => {
          if (a.header.maxZoom < TOWN_ZOOM || a.header.minZoom > TOWN_ZOOM) return []
          const b = a.header.bounds
          const [x0, x1, y0, y1] = tileBox(b.west, b.north, b.east, b.south, TOWN_ZOOM)
          if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_TOWN_TILES) return []
          const all = await pointsIn(a, TOWN_ZOOM, x0, x1, y0, y1)
          return all.filter((p) => p.kind === 'locality')
        })()
      )
    }
    return towns.get(a.name)
  }

  /**
   * Where a place is, by the lookup order above; null when nothing knows it.
   * @param {string} name
   * @param {{ lat: number, lon: number } | null} [near]
   * @returns {Promise<(NamedPlace & { source: string }) | null>}
   */
  async function resolve(name, near = null) {
    if (near) {
      const around = await namesAround(near, 15)
      const m = around && matchName(name, around.names)
      if (m) return { ...m, source: `offline map ${around.archive}` }
    }
    for (const a of await loadArchives()) {
      const m = matchName(name, await townsOf(a))
      if (m) return { ...m, source: `offline map ${a.name}` }
    }
    const c = library ? await library.coords(name) : null
    return c ? { name: c.title, kind: 'place', lat: c.lat, lon: c.lon, source: `the ${c.book} article` } : null
  }

  /**
   * A place question as a cited chunk, or null when it is not one, nothing was found, or anything failed (logged).
   * @param {string} question
   * @returns {Promise<PlaceChunk | null>}
   */
  async function ground(question) {
    try {
      const ask = parsePlaceQuestion(question)
      if (!ask) return null
      const nearPlace = ask.near ? await resolve(ask.near) : null
      const found = await resolve(ask.name, nearPlace)
      if (!found) return null
      const around = await namesAround(found, ask.kind === 'around' ? 2 : 3)
      const text = describePlace(
        found,
        nearPlace ? { name: nearPlace.name, lat: nearPlace.lat, lon: nearPlace.lon } : null,
        around?.names ?? []
      )
      return {
        text,
        score: 0.9,
        metadata: {
          article_title: found.name,
          archive_title: `${found.name} — offline map (Protomaps © OpenStreetMap contributors)`,
          source: `place:${normName(found.name)}`,
          origin: 'places',
        },
      }
    } catch (error) {
      log(`[places] no place answer: ${error?.message || error}`)
      return null
    }
  }

  /** Close the map files. The lookup can be used again afterwards; it reopens them. */
  async function close() {
    const list = handles.splice(0)
    archives = null
    towns.clear()
    await Promise.all(list.map((h) => h.close().catch(() => {})))
  }

  return { resolve, namesAround, ground, close }
}
