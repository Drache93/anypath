import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import * as nip44 from 'nostr-tools/nip44'
import * as pure from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import { derive } from '../lib/geo.ts'
import Rooms, { AHEAD, EACH, KIND, RECORD, RECORDS, label } from '../lib/rooms.ts'
import { clock } from './fake.ts'

const NOW = 1_700_000_000_000
const SECRET = b4a.alloc(32, 1)
const OTHER = b4a.alloc(32, 2)
const ANA = b4a.alloc(32, 3)
const BOYAN = b4a.alloc(32, 4)

const text = (data?: Uint8Array | null) => (data ? b4a.toString(data) : null)
const copy = (value: unknown) => JSON.parse(JSON.stringify(value))

function member(author: Uint8Array, c = clock(NOW), state?: any): Rooms {
  const rooms = new Rooms(author, { now: c.now, state, shared: ['picture'] })
  rooms.follow('home', SECRET)
  return rooms
}

// Everything one holds, handed to another as a path would.
function pass(from: Rooms, to: Rooms): unknown[] {
  return from.events('home').map((e) => to.take(copy(e)))
}

// What someone with the room's key but no scruples could sign: any event,
// sealed and dated as they like.
function forge(inner: unknown, name: string, at: number): Event {
  const key = derive(SECRET, 'anypath room key')
  const seal = label(SECRET, 'anypath room seal')
  return pure.finalizeEvent(
    {
      kind: KIND,
      created_at: at,
      tags: [['d', name]],
      content: nip44.encrypt(JSON.stringify(inner), seal)
    },
    key.secret
  )
}

const opened = (e: Event) =>
  JSON.parse(nip44.decrypt(e.content, label(SECRET, 'anypath room seal'))) as Event

test('a shared record, and one of your own', (t) => {
  const ana = member(ANA)
  const boyan = member(BOYAN)
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  ana.put('home', 'profile', b4a.from('ana'))
  const got: any[] = []
  boyan.on('record', (id, r) => got.push([id, (r as any).slot, (r as any).author]))
  t.alike(pass(ana, boyan), [true, true])

  t.is(text(boyan.get('home', 'picture', { shared: true })?.data), 'a cat')
  t.is(boyan.get('home', 'picture', { shared: true })?.author, ana.publicKey, 'says who set it')
  t.is(boyan.get('home', 'profile'), null, "not boyan's")
  t.is(text(boyan.get('home', 'profile', { author: ana.publicKey })?.data), 'ana')
  t.alike(got, [
    ['home', 'picture', ana.publicKey],
    ['home', 'profile', ana.publicKey]
  ])
})

test('the newest wins, whichever order they come in', (t) => {
  const c = clock(NOW)
  const ana = member(ANA, c)
  const boyan = member(BOYAN, c)
  ana.put('home', 'picture', b4a.from('one'), { shared: true })
  const [one] = ana.events('home')
  pass(ana, boyan)
  boyan.put('home', 'picture', b4a.from('two'), { shared: true })
  pass(boyan, ana)
  t.is(text(ana.get('home', 'picture', { shared: true })?.data), 'two', 'in the same second too')
  t.is(ana.take(copy(one)), false)
  t.is(text(ana.get('home', 'picture', { shared: true })?.data), 'two')
})

test('set at once by two, everyone settles on the same one', (t) => {
  const ana = member(ANA)
  const boyan = member(BOYAN)
  ana.put('home', 'picture', b4a.from('hers'), { shared: true })
  boyan.put('home', 'picture', b4a.from('his'), { shared: true })
  const [hers] = ana.events('home')
  const [his] = boyan.events('home')
  ana.take(his)
  boyan.take(hers)
  t.is(ana.events('home')[0].id, boyan.events('home')[0].id)
})

test('nobody outside the room can open or place a record', (t) => {
  const ana = member(ANA)
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  const eve = new Rooms(BOYAN, { now: () => NOW })
  eve.follow('home', OTHER)
  t.alike(pass(ana, eve), [null])

  const seen = JSON.stringify(ana.events('home'))
  for (const secret of [
    'picture',
    'home',
    ana.publicKey,
    b4a.toString(b4a.from('a cat'), 'base64')
  ]) {
    t.absent(seen.includes(secret))
  }
})

test("a member can't write, replay or move someone else's record", (t) => {
  const c = clock(NOW)
  const ana = member(ANA, c)
  const boyan = member(BOYAN, c)
  ana.put('home', 'profile', b4a.from('old'))
  const [old] = ana.events('home')
  c.tick(60_000)
  ana.put('home', 'profile', b4a.from('new'))
  pass(ana, boyan)

  const at = Math.floor(c.now() / 1000) + 5
  const name = old.tags[0][1]
  const inner = opened(old)
  t.is(boyan.take(forge(inner, name, at)), null, 'the old one under a new date')
  t.is(boyan.take(forge({ ...inner, created_at: at }, name, at)), null, 'and dated inside too')

  // Signed by another author, for her slot.
  const eve = pure.finalizeEvent(
    { kind: KIND, created_at: at, tags: inner.tags, content: inner.content },
    BOYAN
  )
  t.is(boyan.take(forge(eve, name, at)), null)

  // Hers, in the shared slot's place.
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  const picture = ana.events('home').find((e) => e.tags[0][1] !== name)!
  t.is(boyan.take(forge(inner, picture.tags[0][1], inner.created_at)), null)
  t.is(text(boyan.get('home', 'profile', { author: ana.publicKey })?.data), 'new')
})

test("a record from another room isn't taken", (t) => {
  const ana = member(ANA)
  ana.follow('club', OTHER)
  ana.put('club', 'profile', b4a.from('ana'))
  const inner = JSON.parse(
    nip44.decrypt(ana.events('club')[0].content, label(OTHER, 'anypath room seal'))
  )
  ana.put('home', 'profile', b4a.from('ana'))
  const name = ana.events('home')[0].tags[0][1]
  const boyan = member(BOYAN)
  t.is(boyan.take(forge(inner, name, inner.created_at)), null)
})

test('kept between runs, followed yet or not', (t) => {
  const ana = member(ANA)
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  const saved = copy(ana)

  const again = new Rooms(ANA, { now: () => NOW, state: copy(saved), shared: ['picture'] })
  t.alike(copy(again), saved, 'saved again before it was followed')
  again.follow('home', SECRET)
  t.is(text(again.get('home', 'picture', { shared: true })?.data), 'a cat')
  t.alike(copy(again), saved)
})

test('a damaged save loses only what is damaged', (t) => {
  const ana = member(ANA)
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  const [good] = copy(ana).home
  const bad = [
    null,
    7,
    {},
    { ...good, tags: [] },
    { ...good, tags: [[]] },
    { ...good, content: '' }
  ]
  const again = member(ANA, clock(NOW), { home: [...bad, good], club: 'what' })
  t.is(again.records('home').length, 1)
  t.execution(() => again.follow('club', OTHER))
  t.is(member(ANA, clock(NOW), { home: null }).records('home').length, 0)
})

test('left, a room is forgotten; one secret, one id', (t) => {
  const ana = member(ANA)
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  t.exception(() => ana.follow('home again', SECRET))
  ana.unfollow('home')
  t.is(ana.get('home', 'picture', { shared: true }), null)
  t.alike(ana.followed(), [])
  t.alike(copy(ana), {})
})

test('dated far ahead: refused from others, signed again if yours', (t) => {
  const ahead = clock(NOW + 3 * AHEAD * 1000)
  const ana = member(ANA, ahead)
  ana.put('home', 'profile', b4a.from('ana'))
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  t.alike(pass(ana, member(BOYAN)), [false, false])

  // The clock was put right, and ekho started again.
  const again = member(ANA, clock(NOW), copy(ana))
  t.alike(pass(again, member(BOYAN)), [true, true])
  t.is(text(again.get('home', 'profile')?.data), 'ana')
})

test('steady: a start with the clock behind undoes nothing', (t) => {
  const c = clock(NOW)
  const ana = new Rooms(ANA, { now: c.now, steady: true })
  ana.follow('home', SECRET)
  ana.put('home', 'stove', b4a.from('v1'))
  ana.put('home', 'loft', b4a.from('v1'))
  const elsewhere = ana.events('home')
  c.tick(1000)
  ana.put('home', 'stove', b4a.from('v2'))
  ana.put('home', 'loft', b4a.alloc(0))

  const behind = clock(NOW - 48 * AHEAD * 1000)
  const again = new Rooms(ANA, { now: behind.now, steady: true, state: copy(ana) })
  again.follow('home', SECRET)
  t.alike(again.events('home'), ana.events('home'), 'as they were signed')
  for (const event of elsewhere) t.is(again.take(event), false)
  t.is(text(again.get('home', 'stove')?.data), 'v2')
  t.is(again.get('home', 'loft')?.data.byteLength, 0, 'still gone')

  // Changed before the clock is right again: later than both.
  again.put('home', 'stove', b4a.from('v3'))
  t.ok(again.events('home').every((e) => e.created_at >= NOW / 1000 - 1))
})

test('no one author can fill a room: their newest are kept, theirs too', (t) => {
  const c = clock(NOW)
  const ana = member(ANA, c)
  const eve = member(BOYAN, c)
  for (let i = 0; i < EACH + 4; i++) {
    c.tick(1000)
    eve.put('home', 'slot ' + i, b4a.from('x'))
    pass(eve, ana)
  }
  t.is(eve.records('home').length, EACH)
  const slots = ana.records('home').map((r) => r.slot)
  t.is(slots.length, EACH)
  t.absent(slots.includes('slot 3'))
  t.ok(slots.includes('slot 4'))
})

test('only shared slots the app names are taken', (t) => {
  const eve = new Rooms(BOYAN, { now: () => NOW, shared: ['junk'] })
  eve.follow('home', SECRET)
  eve.put('home', 'junk', b4a.from('x'), { shared: true })
  const ana = member(ANA)
  t.exception(() => ana.put('home', 'junk', b4a.from('x'), { shared: true }))
  t.alike(pass(eve, ana), [false])
  t.alike(pass(eve, member(ANA, clock(NOW), copy(eve))), [false])
})

test('in a full room the oldest makes way, never yours or a shared one', (t) => {
  const c = clock(NOW)
  const ana = member(ANA, c)
  ana.put('home', 'profile', b4a.from('ana'))
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  const others: Rooms[] = []
  for (let i = 0; i < RECORDS / EACH; i++) {
    c.tick(1000)
    const other = member(b4a.alloc(32, 10 + i), c)
    for (let j = 0; j < EACH; j++) other.put('home', 'slot ' + j, b4a.from('x'))
    pass(other, ana)
    others.push(other)
  }
  t.is(ana.records('home').length, RECORDS)
  c.tick(1000)
  const late = member(BOYAN, c)
  late.put('home', 'profile', b4a.from('boyan'))
  t.alike(pass(late, ana), [true])
  t.is(ana.records('home').length, RECORDS)
  t.ok(ana.get('home', 'profile'))
  t.ok(ana.get('home', 'picture', { shared: true }))
  const dropped = others[0]
    .events('home')
    .filter((e) => !ana.events('home').some((h) => h.id === e.id))
  t.is(dropped.length, 3)
  const [d] = dropped
  t.alike(
    ana.wanted('home', [[d.tags[0][1], d.created_at, d.id]]),
    [],
    'and is not asked for again'
  )
})

test('one dated at the limit can be replaced at once', (t) => {
  const ana = member(ANA, clock(NOW + AHEAD * 1000))
  const c = clock(NOW)
  const [boyan, vera] = [member(BOYAN, c), member(b4a.alloc(32, 5), c)]
  ana.put('home', 'picture', b4a.from('a cat'), { shared: true })
  pass(ana, boyan)
  pass(ana, vera)
  boyan.put('home', 'picture', b4a.from('a dog'), { shared: true })
  t.alike(pass(boyan, vera), [true])
})

test('the biggest record goes across whole; empty takes one away', (t) => {
  const c = clock(NOW)
  const ana = member(ANA, c)
  const boyan = member(BOYAN, c)
  ana.put('home', 'profile', b4a.alloc(RECORD, 7))
  t.ok(JSON.stringify(ana.events('home')[0]).length < 60_000, 'fits a relay frame')
  pass(ana, boyan)
  t.is(boyan.get('home', 'profile', { author: ana.publicKey })?.data.byteLength, RECORD)
  ana.put('home', 'profile', new Uint8Array(0))
  pass(ana, boyan)
  t.is(boyan.get('home', 'profile', { author: ana.publicKey })?.data.byteLength, 0)
})

test('a changed event is refused, even one checked before', (t) => {
  const ana = member(ANA)
  const boyan = member(BOYAN)
  ana.put('home', 'profile', b4a.from('ana'))
  const [real] = ana.events('home')
  pure.verifyEvent(real)
  t.is(boyan.take({ ...real, created_at: real.created_at + 5 }), null)
  t.is(boyan.take({ ...real, content: real.content.slice(0, -4) + 'AAAA' }), null)
  t.is(boyan.take(real), true)
})

test('the keys from a secret, and how a record is made, never change', (t) => {
  const rooms = member(ANA, clock(NOW), { home: [MADE] })
  t.is(text(rooms.get('home', 'picture', { shared: true })?.data), 'a cat')
  t.is(
    b4a.toString(rooms.topic(SECRET), 'hex'),
    '5f76b1db374c4904d8a19543b100d570a1a2072c0efc31662ca974279ff782d0'
  )
})

// A record made by the first version.
const MADE = {
  id: 'bad257b807ee8ee1b9e80ff5489100fed9eeaa2c0aa25d9ab558968763a67d00',
  pubkey: '3784fad585c9cd935bf0ca227ecc56f01e8f101d785033785833ee001efa94b5',
  created_at: 1700000000,
  kind: 30078,
  tags: [['d', '55b7a1c7682d3190ab967badd4c6e0d88e8a571a691772ae8fb24646043cf33e']],
  content:
    'AqON12vQoA+IojsARmWHd0WwYMmUIe19jm2WC8lD4nfQm3YMQPFiXOE5/LZ0KabdpiV5GMDxKPT787lrNV1SLF14AX2EcspEMefHHDmfGZcVAKdrVa9ZY8wsmpmsXezbeAEP9izT+si1bVGpfstCIbTKuBVIlZaKYOf22gt3Vy7llOnryuzPmlffX7uiCSpH9tEv967JCd58eioF1Ge6rDYG16Cz2pq8YAlqD6MfukhpHFh49SAiXEpgnvXX6Ubh74trdYi7s16s+JvNUpNdCjLZ0Bw8ekvf8NChLuS8coBHUrtjhlNploOJJOhnXtsZygdwhbMdJ1vVy1W9NXPPMP1i2lwgNt+4B0mZHV82+sWTV+p3PNGlMBEtQs6xLyzSHyszV+YeFs09/q0VgLuaXihipKaT2CnzotIbAIp3xyDD07toimQwh9K+PsILdQte8gnldYg09fgpl45Cxq7S+UfoldxD1fvA1Em14hMBTFiNQVoR6dNerDNt3o27mW1E3iRylEwwHtRWfpWz+Df3WmpLDIIJpROofT3UoRopw2VbT40jFjqRh4w8bi55FTiYxked1tgGBysyJZ7Nf1+GtHrcRT83RO73u/7OJKMuKV7bXZbGSaLRjFAz5oEfnoCwGJqIEa9EKbqjW799pxNalOWZDSgCV9pfYA3pcMqh9oyZ4vc=',
  sig: '8b01468e934a8c29e45d4bc317cd392ecaf7813f96e07e5a364930c1979161ca2376773d69455ccc8e6a0e95ba5965a6ea0c6611ad27e08897e7c358a16d7a05'
}

test('only the slots the app names are taken, from anyone', (t) => {
  const opts = { shared: ['picture'], own: ['card'], now: clock(NOW).now }
  const ana = new Rooms(ANA, opts)
  ana.follow('home', SECRET)
  t.exception(() => ana.put('home', 'junk', b4a.from('mine')), /Not a slot/)

  // One that takes any slot fills the room.
  const boyan = member(BOYAN)
  boyan.put('home', 'junk', b4a.from('his'))
  boyan.put('home', 'card', b4a.from('boyan'))
  boyan.put('home', 'picture', b4a.from('a cat'), { shared: true })
  t.alike(pass(boyan, ana), [false, true, true])
  t.alike(
    ana
      .records('home')
      .map((r) => r.slot)
      .sort(),
    ['card', 'picture']
  )

  // Kept from a run that took any.
  const again = new Rooms(ANA, { ...opts, state: copy(boyan.toJSON()) })
  again.follow('home', SECRET)
  t.alike(
    again
      .records('home')
      .map((r) => r.slot)
      .sort(),
    ['card', 'picture']
  )
})

test('a room for thousands, when the app says so', (t) => {
  const phone = new Rooms(ANA, { most: 5000, each: 5000, now: () => NOW })
  phone.follow('notes', SECRET)
  for (let i = 0; i < RECORDS + 10; i++) phone.put('notes', 'note ' + i, b4a.from('x'))
  t.is(phone.records('notes').length, RECORDS + 10)
  const dates = new Map<number, number>()
  for (const { at } of phone.records('notes')) dates.set(at, (dates.get(at) ?? 0) + 1)
  t.ok(Math.max(...dates.values()) <= 20, 'never many in one second, for relays that cap answers')
})

test('trusted state skips the signatures, and nothing else', (t) => {
  const ana = member(ANA)
  ana.put('home', 'profile', b4a.from('ana'))
  ana.put('home', 'about', b4a.from('hi'))
  const state = copy(ana)
  const [profile, about] = state.home
  profile.sig = '0'.repeat(128)
  about.content = 'junk'
  const slots = (trusted: boolean) => {
    const rooms = new Rooms(ANA, { now: () => NOW, state: copy(state), trusted })
    rooms.follow('home', SECRET)
    return rooms.records('home').map((r) => r.slot)
  }
  t.alike(slots(false), [])
  t.alike(slots(true), ['profile'])
  const late = new Rooms(ANA, { now: () => NOW, trusted: true })
  late.follow('home', SECRET)
  t.is(late.take(copy(profile)), null, 'what comes in is checked')
})

test('a full room with nothing to make way still asks for a new one of yours', (t) => {
  const c = clock(NOW)
  const opts = { now: c.now, shared: ['picture'], most: 20, each: 20 }
  const phone = new Rooms(ANA, opts)
  phone.follow('notes', SECRET)
  phone.put('notes', 'picture', b4a.from('x'), { shared: true })
  for (let i = 0; i < 19; i++) phone.put('notes', 'note ' + i, b4a.from('x'))
  const mac = new Rooms(ANA, { ...opts, state: JSON.parse(JSON.stringify(phone)) })
  mac.follow('notes', SECRET)
  c.tick(1000)
  phone.put('notes', 'new', b4a.from('x'))
  const event = phone.events('notes').at(-1)!
  const held: [string, number, string][] = [[event.tags[0][1], event.created_at, event.id]]
  t.alike(mac.wanted('notes', held), held)
  t.ok(mac.take(event))
})
