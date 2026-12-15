// End-to-end place answers (Fraymus Ultimate place_lookup_service.ts, ported to library/places.mjs): real PMTiles files
// in a folder, then towns, then Wikipedia coordinates through the Kiwix client against a local kiwix stand-in.
import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlaceLookup, createKiwixClient, haversineKm } from '../../library/index.mjs'
import { buildPmtiles, tilesFor } from './helpers/pmtiles_fixture.mjs'
import { startKiwix } from './helpers/kiwix_fixture.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const TMP = join(HERE, `.tmp-places-${process.pid}`)
const MAPS = join(TMP, 'maps')
const LEAF_MAPS = join(TMP, 'leaf-maps')

const PLACES = [
  { name: 'Edinburgh', kind: 'locality', lat: 55.9533, lon: -3.1883 },
  { name: 'Leith', kind: 'locality', lat: 55.9757, lon: -3.1713 },
  { name: 'Old Town', kind: 'neighbourhood', lat: 55.9486, lon: -3.1925 },
  { name: "Arthur's Seat", kind: 'peak', lat: 55.9441, lon: -3.1618 },
  { name: 'West Princes Street Gardens', kind: 'park', lat: 55.9505, lon: -3.201 },
  { name: 'Castle Terrace Car Park', kind: 'parking', lat: 55.9475, lon: -3.2045 },
  { name: 'Allermuir Hill', kind: 'peak', lat: 55.8858, lon: -3.2405 },
  { name: 'Dùn Èideann Castle', kind: 'castle', lat: 55.9486, lon: -3.1999, layer: 'pois', props: { 'name:en': 'Edinburgh Castle' } },
  { name: 'Glasgow', kind: 'locality', lat: 55.8642, lon: -4.2518 },
]
const BOUNDS = { west: -5, south: 55, east: -2, north: 57 }

let kiwix
const logs = []
before(async () => {
  await mkdir(MAPS, { recursive: true })
  await mkdir(LEAF_MAPS, { recursive: true })
  await writeFile(join(MAPS, 'scotland.pmtiles'), buildPmtiles(tilesFor(PLACES, 8), { bounds: BOUNDS, maxZoom: 8 }))
  await writeFile(join(MAPS, 'broken.pmtiles'), Buffer.from('this is not a map'))
  await writeFile(join(MAPS, 'notes.txt'), 'ignored')
  await writeFile(join(LEAF_MAPS, 'scotland.pmtiles'), buildPmtiles(tilesFor(PLACES, 8), { bounds: BOUNDS, maxZoom: 8, leaf: true }))
  kiwix = await startKiwix()
})
after(async () => {
  await kiwix?.close()
  await rm(TMP, { recursive: true, force: true })
})

function lookup(dir = MAPS, withLibrary = true) {
  const library = withLibrary ? createKiwixClient(kiwix.url, { timeoutMs: 3000 }) : null
  return createPlaceLookup({ mapsDir: dir, library, log: (m) => logs.push(m) })
}

test('"where is" a town: found among the map\'s towns, with landmarks within 5 km', async () => {
  const p = lookup()
  try {
    const chunk = await p.ground('Where is Leith?')
    assert.ok(chunk)
    assert.equal(chunk.score, 0.9)
    assert.deepEqual(chunk.metadata, {
      article_title: 'Leith',
      archive_title: 'Leith — offline map (Protomaps © OpenStreetMap contributors)',
      source: 'place:leith',
      origin: 'places',
    })
    assert.match(chunk.text, /^Leith is a town at latitude 55\.97\d+, longitude -3\.17\d+ \(offline map scotland\.pmtiles\)\./)
    assert.match(chunk.text, /Named places nearby: Edinburgh \(town, 2\.\d km S/)
    assert.doesNotMatch(chunk.text, /Car Park/, 'a car park is not a landmark')
    assert.doesNotMatch(chunk.text, /Allermuir/, 'more than 5 km away')
    assert.doesNotMatch(chunk.text, /Glasgow/)
    assert.ok(logs.some((m) => /broken\.pmtiles: not a PMTiles archive/.test(m)), 'the broken file is skipped and logged')
  } finally {
    await p.close()
  }
})

test('"how far is X from Y": distance and direction between two towns', async () => {
  const p = lookup()
  try {
    const chunk = await p.ground('How far is Glasgow from Edinburgh?')
    assert.ok(chunk)
    const m = chunk.text.match(/It is (\d+\.\d) km (\w+) of Edinburgh \(straight-line distance; roads are longer\)\./)
    assert.ok(m, chunk.text)
    const truth = haversineKm({ lat: 55.9533, lon: -3.1883 }, { lat: 55.8642, lon: -4.2518 })
    assert.ok(Math.abs(Number(m[1]) - truth) < 0.3, `${m[1]} vs ${truth}`)
    assert.equal(m[2], 'W')
  } finally {
    await p.close()
  }
})

test('"where is X near Y": the map\'s own names around Y find peaks and parks; partial names match whole words', async () => {
  const p = lookup()
  try {
    const seat = await p.ground("Where is Arthur's Seat near Edinburgh?")
    assert.match(seat.text, /^Arthur's Seat is a peak at latitude 55\.94/)
    // positions in a zoom-8 tile are quantised to about 20 m, so allow a little either way
    const truth = haversineKm({ lat: 55.9533, lon: -3.1883 }, { lat: 55.9441, lon: -3.1618 })
    const km = Number(seat.text.match(/It is (\d+\.\d) km ESE of Edinburgh/)?.[1])
    assert.ok(Math.abs(km - truth) < 0.15, `${km} vs ${truth}`)
    assert.match(seat.text, /Named places nearby: Edinburgh \(town, 2\.0 km WNW\); Old Town/)
    const gardens = await p.resolve('Princes Street Gardens', { lat: 55.9533, lon: -3.1883 })
    assert.equal(gardens.name, 'West Princes Street Gardens')
    assert.equal(gardens.kind, 'park')
    assert.equal(gardens.source, 'offline map scotland.pmtiles')
    assert.equal(await p.resolve("Arthur's Seat"), null, 'without "near", only towns and the library are asked')
  } finally {
    await p.close()
  }
})

test('"what is around X near Y": the English name of a POI is used; the place itself is not listed as nearby', async () => {
  const p = lookup()
  try {
    const chunk = await p.ground("What's around Old Town near Edinburgh?")
    assert.match(chunk.text, /^Old Town is a neighbourhood/)
    assert.match(chunk.text, /Edinburgh Castle \(castle, 0\.\d km W/)
    assert.doesNotMatch(chunk.text, /Dùn Èideann/)
    assert.doesNotMatch(chunk.text, /Old Town \(/)
  } finally {
    await p.close()
  }
  const bare = lookup(MAPS, false)
  try {
    assert.equal(await bare.ground("What's around the Old Town?"), null, 'a neighbourhood without "near" is not a town')
  } finally {
    await bare.close()
  }
})

test('a place on no map comes from its Wikipedia article\'s <span class="geo"> through the Kiwix client', async () => {
  const p = lookup()
  try {
    const chunk = await p.ground('Where is Bell Rock?')
    assert.ok(chunk)
    assert.equal(
      chunk.text,
      'Bell Rock is a place at latitude 34.80029, longitude -111.76460 (the Wikipedia & friends article).'
    )
    assert.equal(chunk.metadata.source, 'place:bell rock')
    const asked = kiwix.requests.map((u) => u.pathname)
    assert.ok(asked.includes('/suggest'))
    assert.ok(asked.includes('/content/wikipedia_en_all_maxi_2024-01/A/Bell_Rock'))
    assert.equal(await p.ground('Where is Atlantis?'), null, 'an article without coordinates')
    assert.equal(await p.ground('Where is Nowhere Special?'), null, 'no article at all')
    assert.equal(await p.ground('How much paracetamol can an adult take?'), null, 'not a place question')
  } finally {
    await p.close()
  }
})

test('a map whose tiles sit behind a leaf directory answers the same', async () => {
  const p = lookup(LEAF_MAPS, false)
  try {
    const chunk = await p.ground('How far is Leith from Glasgow?')
    assert.match(chunk.text, /^Leith is a town/)
    assert.match(chunk.text, /km (E|ENE) of Glasgow/)
  } finally {
    await p.close()
  }
})

test('no maps folder and no library: no answer, no error', async () => {
  const p = createPlaceLookup({ mapsDir: join(TMP, 'does-not-exist') })
  assert.equal(await p.ground('Where is Leith?'), null)
  assert.equal(await p.namesAround({ lat: 55.95, lon: -3.19 }, 3), null)
  await p.close()
})
