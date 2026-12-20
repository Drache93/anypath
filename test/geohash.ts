import test from 'brittle'
import { valid, center, closest, encode, georelays, level, neighbours } from '../lib/geohash.ts'

test('a geohash is base32 letters, one to twelve, any case', (t) => {
  t.ok(valid('sx8d'))
  t.ok(valid('SX8D'))
  t.ok(valid('u'))
  t.absent(valid(''))
  t.absent(valid('sx8a'), 'a is not a geohash letter')
  t.absent(valid('sx8d sx8d'))
  t.absent(valid('s'.repeat(13)))
})

test('the centre of a cell', (t) => {
  const c = center('u4pruydqqvj')
  t.ok(Math.abs(c.lat - 57.64911) < 0.0001)
  t.ok(Math.abs(c.lon - 10.40744) < 0.0001)
  const sofia = center('sx8d')
  t.ok(sofia.lat > 42 && sofia.lat < 43 && sofia.lon > 23 && sofia.lon < 24)
})

test('a position as a cell of any length', (t) => {
  t.is(encode(57.64911, 10.40744, 11), 'u4pruydqqvj')
  t.is(encode(41.8383, 23.4885, 5), 'sx2wn', 'Bansko’s centre')
  t.is(encode(41.8383, 23.4885, 2), 'sx')
  t.is(encode(-33.8688, 151.2093, 6), 'r3gx2f', 'south and east of zero')
  t.is(encode(90, 180, 3), 'zzz', 'the far corner')
})

test('the eight cells around a cell, of the same length', (t) => {
  t.alike(
    neighbours('sx2wn').sort(),
    ['sx2tv', 'sx2ty', 'sx2tz', 'sx2wj', 'sx2wp', 'sx2wq', 'sx2wr', 'sx2wm'].sort()
  )
  for (const cell of neighbours('sx8d')) t.is(cell.length, 4)
  t.absent(neighbours('sx8d').includes('sx8d'), 'not itself')
})

test('around a cell across the date line and at a pole', (t) => {
  const east = neighbours('rzzz')
  t.is(east.length, 8)
  t.ok(
    east.some((cell) => cell.startsWith('2')),
    'wraps to the western side'
  )
  const north = neighbours('zzzz')
  t.is(north.length, 5, 'nothing north of the pole')
})

test('levels by length, as Bitchat names them', (t) => {
  t.is(level('sx'), 'region')
  t.is(level('sx8'), 'province', 'three letters count as a province, as in Bitchat')
  t.is(level('s'), 'region')
  t.is(level('sx8dcmpqr'), 'building', 'and anything smaller')
  t.is(level(''), null)
  t.is(level('sx8d'), 'province')
  t.is(level('sx8dc'), 'city')
  t.is(level('sx8dcm'), 'neighborhood')
  t.is(level('sx8dcmp'), 'block')
  t.is(level('sx8dcmpq'), 'building')
})

test('relays from Bitchat’s list: host, latitude, longitude', (t) => {
  const csv = [
    'Relay URL,Latitude,Longitude',
    'relay.near.example,42.69,23.32',
    'wss://relay.far.example/,40.71,-74.0',
    'bad line',
    'relay.nowhere.example,north,east',
    ''
  ].join('\n')
  t.alike(georelays(csv), [
    { url: 'wss://relay.near.example', lat: 42.69, lon: 23.32 },
    { url: 'wss://relay.far.example', lat: 40.71, lon: -74 }
  ])
})

test('the closest relays to a cell, nearest first, ties by URL so everyone picks the same', (t) => {
  const relays = [
    { url: 'wss://new-york.example', lat: 40.71, lon: -74 },
    { url: 'wss://b.sofia.example', lat: 42.69, lon: 23.32 },
    { url: 'wss://a.sofia.example', lat: 42.69, lon: 23.32 },
    { url: 'wss://berlin.example', lat: 52.52, lon: 13.4 }
  ]
  t.alike(closest(relays, 'sx8d', 3), [
    'wss://a.sofia.example',
    'wss://b.sofia.example',
    'wss://berlin.example'
  ])
  t.is(closest(relays, 'sx8d').length, 4, 'five by default, or all there are')
  t.alike(closest(relays, 'not a cell'), [])
})

test('around a cell across the date line westward, at the south pole, and one letter long', (t) => {
  const southwest = neighbours('0000')
  t.ok(
    southwest.some((cell) => cell.startsWith('p')),
    'wraps to the eastern side'
  )
  t.is(southwest.length, 5, 'nothing south of the pole')
  const wide = neighbours('s')
  t.is(wide.length, 8)
  for (const cell of wide) t.is(cell.length, 1)
})
