import test from 'brittle'
import { valid, center, closest, georelays, level } from '../lib/geohash.ts'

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

test('levels by length, as Bitchat names them', (t) => {
  t.is(level('sx'), 'region')
  t.is(level('sx8'), null)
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
