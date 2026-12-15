// Ported from Fraymus Ultimate admin/tests/unit/places.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD):
// the question rules, name matching, distance and the sentences. The reader half of that spec is in pmtiles.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bearing,
  bearingDegrees,
  describePlace,
  haversineKm,
  matchName,
  normName,
  parsePlaceQuestion,
} from '../../library/index.mjs'

test('place questions are recognised; searches and other questions are not', () => {
  assert.deepEqual(parsePlaceQuestion('Where is Bell Rock near Sedona?'), { kind: 'where', name: 'Bell Rock', near: 'Sedona' })
  assert.deepEqual(parsePlaceQuestion('How far is Bell Rock from Sedona, and in which direction?'), {
    kind: 'distance',
    name: 'Bell Rock',
    near: 'Sedona',
  })
  assert.deepEqual(parsePlaceQuestion('distance between Edinburgh and Glasgow'), {
    kind: 'distance',
    name: 'Glasgow',
    near: 'Edinburgh',
  })
  assert.deepEqual(parsePlaceQuestion('directions to Leith from Glasgow?'), { kind: 'distance', name: 'Leith', near: 'Glasgow' })
  assert.deepEqual(parsePlaceQuestion("What's around the Old Town?"), { kind: 'around', name: 'Old Town', near: null })
  assert.deepEqual(parsePlaceQuestion("What's around Old Town near Edinburgh?"), {
    kind: 'around',
    name: 'Old Town',
    near: 'Edinburgh',
  })
  assert.deepEqual(parsePlaceQuestion('Where is Leith'), { kind: 'where', name: 'Leith', near: null })
  assert.equal(parsePlaceQuestion('Where is the nearest hospital?'), null, 'a search, not a named place')
  assert.equal(parsePlaceQuestion('How much paracetamol can an adult take?'), null)
  assert.equal(parsePlaceQuestion('Write a poem about cats'), null)
  assert.equal(parsePlaceQuestion('where'), null, 'too short')
  assert.equal(parsePlaceQuestion(`where is ${'x'.repeat(400)}`), null, 'too long')
})

test('names match exactly, or a longer map name that contains every word', () => {
  const names = [{ name: 'West Princes Street Gardens' }, { name: 'Old Town' }, { name: "Arthur's Seat" }, { name: 'Leith' }]
  assert.equal(matchName('Princes Street Gardens', names)?.name, 'West Princes Street Gardens')
  assert.equal(matchName('the old town', names)?.name, 'Old Town')
  assert.equal(matchName('Arthurs Seat', names)?.name, "Arthur's Seat")
  assert.equal(matchName('Town', names), null, 'one word only matches exactly')
  assert.equal(matchName('Edinburgh Old Town Renewal', names), null, 'an organisation is not the neighbourhood')
  assert.equal(normName('Café  Été — The Place!'), 'cafe ete place')
})

test('distance and direction, and the sentences the assistant is given', () => {
  const sedona = { lat: 34.8697, lon: -111.761 }
  const bell = { name: 'Bell Rock', kind: 'peak', lat: 34.80029, lon: -111.764603 }
  assert.match(bearing(sedona, bell).text, /^7\.\d km S$/)
  const text = describePlace({ ...bell, source: 'offline map arizona.pmtiles' }, { name: 'Sedona', ...sedona }, [
    { name: 'Courthouse Butte', kind: 'peak', lat: 34.8085, lon: -111.7575 },
    { name: 'Far Away', kind: 'peak', lat: 35.5, lon: -111.7 },
    { name: 'Courthouse Vista', kind: 'parking', lat: 34.806, lon: -111.767 },
  ])
  assert.match(text, /^Bell Rock is a peak at latitude 34\.80029/)
  assert.match(text, /km S of Sedona \(straight-line distance/)
  assert.match(text, /Courthouse Butte \(peak, /)
  assert.doesNotMatch(text, /Far Away/, 'only places within 5 km')
  assert.doesNotMatch(text, /Courthouse Vista/, 'a car park is not a landmark')
})

test('haversine distance and compass bearing against known values', () => {
  // London to Paris is about 343.5 km great-circle, initial bearing about 148° (SSE)
  const london = { lat: 51.5074, lon: -0.1278 }
  const paris = { lat: 48.8566, lon: 2.3522 }
  assert.ok(Math.abs(haversineKm(london, paris) - 343.5) < 1, `${haversineKm(london, paris)}`)
  assert.ok(Math.abs(bearingDegrees(london, paris) - 148.1) < 0.5, `${bearingDegrees(london, paris)}`)
  assert.equal(bearing(london, paris).text, '343.6 km SSE')
  // a quarter of the equator
  assert.ok(Math.abs(haversineKm({ lat: 0, lon: 0 }, { lat: 0, lon: 90 }) - 10007.5) < 1)
  assert.equal(bearingDegrees({ lat: 0, lon: 0 }, { lat: 0, lon: 10 }), 90)
  assert.deepEqual(bearing(london, { lat: 51.5075, lon: -0.1278 }), { km: 0, text: 'here' }, 'under 50 m is here')
  const t = describePlace({ name: 'X', kind: 'locality', lat: 1, lon: 1, source: 's' }, { name: 'X town', lat: 1, lon: 1 }, [])
  assert.equal(t, 'X is a town at latitude 1.00000, longitude 1.00000 (s). It is at X town.')
})

test('nearby places: at most eight, nearest first, the place itself left out', () => {
  const c = { lat: 50, lon: 0 }
  const nearby = Array.from({ length: 12 }, (_, i) => ({ name: `Peak ${i}`, kind: 'peak', lat: 50 + (12 - i) * 0.003, lon: 0 }))
  nearby.push({ name: 'Here Town', kind: 'locality', lat: 50, lon: 0 })
  const text = describePlace({ name: 'Here Town', kind: 'locality', ...c, source: 's' }, null, nearby)
  const listed = text.match(/Peak \d+/g)
  assert.equal(listed.length, 8)
  assert.equal(listed[0], 'Peak 11', 'nearest first')
  assert.doesNotMatch(text, /Here Town \(/)
})
