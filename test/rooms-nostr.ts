import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import * as pure from 'nostr-tools/pure'
import { derive } from '../lib/geo.ts'
import Rooms, { KIND } from '../lib/rooms.ts'
import RoomRelays from '../lib/rooms-nostr.ts'
import FakeRelay from './nostr/fake-relay.ts'
import { clock } from './fake.ts'

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000
const SECRET = b4a.alloc(32, 1)
const OTHER = b4a.alloc(32, 2)
const ANA = b4a.alloc(32, 3)
const BOYAN = b4a.alloc(32, 4)
const SHARED = { shared: true }

// Let queued frames go both ways until nothing moves.
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function member(author: Uint8Array, c: { now: () => number }, relays: FakeRelay[]) {
  const rooms = new Rooms(author, { now: c.now, shared: ['picture'] })
  const paths = new RoomRelays(rooms, { now: c.now })
  for (const relay of relays) paths.attach(relay.url, relay.connect())
  rooms.follow('home', SECRET)
  await settle()
  return { rooms, paths }
}

const picture = (rooms: Rooms) => {
  const found = rooms.get('home', 'picture', SHARED)
  return found === null ? null : b4a.toString(found.data)
}
const cat = b4a.from('a cat')

test('a record reaches someone who joins later, and a change everyone', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const ana = await member(ANA, c, [relay])
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(ana.paths.stored(ana.rooms.events('home')[0]), 1)

  const boyan = await member(BOYAN, c, [relay])
  t.is(picture(boyan.rooms), 'a cat')
  boyan.rooms.put('home', 'picture', b4a.from('a dog'), SHARED)
  await settle()
  t.is(picture(ana.rooms), 'a dog')
})

test('put with no relay on, it goes once one is', async (t) => {
  const relay = new FakeRelay()
  const ana = await member(ANA, clock(NOW), [])
  ana.rooms.put('home', 'picture', cat, SHARED)
  ana.paths.attach(relay.url, relay.connect())
  await settle()
  t.is(relay.events.length, 1)
  t.ok(ana.paths.live())
})

test('what one relay has goes to the others', async (t) => {
  const c = clock(NOW)
  const one = new FakeRelay('wss://one.test')
  const two = new FakeRelay('wss://two.test')
  const ana = await member(ANA, c, [one])
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  const boyan = await member(BOYAN, c, [one, two])
  t.is(picture(boyan.rooms), 'a cat')
  t.alike(two.events, one.events, 'as it was signed')
  t.is(one.frames('EVENT').length, 1, 'not sent back where it came from')
})

test('coming back soon asks only for what is recent, a day later for all', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const ana = await member(ANA, c, [relay])
  const last = () => (relay.frames('REQ').at(-1) as any[])[2]
  t.absent('since' in last())
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()

  relay.sockets[0].destroy()
  await settle()
  t.absent(ana.paths.live())
  c.tick(60_000)
  ana.paths.attach(relay.url, relay.connect())
  await settle()
  t.is(last().since, (NOW - DAY) / 1000)
  t.is(relay.frames('EVENT').length, 0, 'not sent again')

  // Lost there, and noticed on the same connection the day after.
  relay.events = []
  c.tick(DAY)
  ana.paths.check()
  await settle()
  t.absent('since' in last())
  t.is(relay.events.length, 1, 'given back')
})

test('a relay that slows us down gets the rest later', async (t) => {
  const relay = new FakeRelay()
  relay.refuse = 'rate-limited: slow down'
  const ana = await member(ANA, clock(NOW), [relay])
  ana.rooms.put('home', 'picture', cat, SHARED)
  ana.rooms.put('home', 'profile', cat)
  await settle()
  t.is(relay.frames('EVENT').length, 1, 'stopped at the first')
  relay.refuse = null
  ana.paths.check()
  await settle()
  t.is(relay.events.length, 2)
})

test('one it will never take is not offered again', async (t) => {
  const relay = new FakeRelay()
  relay.refuse = 'blocked: too big'
  const ana = await member(ANA, clock(NOW), [relay])
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(relay.frames('EVENT').length, 1)
  t.is(ana.paths.stored(ana.rooms.events('home')[0]), 0)
  ana.paths.check()
  await settle()
  t.is(relay.frames('EVENT').length, 1)
})

test('one it never answers does not hold up the rest', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const ana = await member(ANA, c, [relay])
  const socket = relay.sockets[0]
  const onmessage = socket._onmessage
  socket._onmessage = () => {}
  ana.rooms.put('home', 'picture', cat, SHARED)
  socket._onmessage = onmessage
  ana.rooms.put('home', 'profile', cat)
  await settle()
  t.is(relay.events.length, 0)
  c.tick(60_000)
  ana.paths.check()
  await settle()
  t.is(relay.events.length, 1)
})

test('a subscription the relay closed is opened again', async (t) => {
  const relay = new FakeRelay()
  const ana = await member(ANA, clock(NOW), [relay])
  const sub = (relay.frames('REQ').at(-1) as any[])[1]
  relay.sockets[0].raw(JSON.stringify(['CLOSED', sub, 'error: restarting']))
  await settle()
  t.absent(ana.paths.live())
  ana.paths.check()
  await settle()
  t.ok(ana.paths.live())
})

test('a relay that wants auth first is answered', async (t) => {
  const relay = new FakeRelay()
  relay.private = true
  const ana = await member(ANA, clock(NOW), [relay])
  t.ok(ana.paths.live())
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(relay.events.length, 1)
  t.not(relay.sockets[0].authed, ana.rooms.publicKey)
})

test('yours pushed off a relay by someone with the key goes back on it', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const ana = await member(ANA, c, [relay])
  ana.rooms.put('home', 'profile', b4a.from('ana'))
  await settle()
  const [mine] = relay.events
  c.tick(1000)
  const junk = pure.finalizeEvent(
    { kind: KIND, created_at: mine.created_at + 60, tags: mine.tags, content: 'junk' },
    derive(SECRET, 'anypath room key').secret
  )
  relay.inject(junk)
  await settle()
  const boyan = await member(BOYAN, c, [relay])
  const found = boyan.rooms.get('home', 'profile', { author: ana.rooms.publicKey })
  t.is(b4a.toString(found!.data), 'ana')
})

test('a room joined later is asked for in full; one left no longer is', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const boyan = await member(BOYAN, c, [relay])
  boyan.rooms.follow('club', OTHER)
  boyan.rooms.put('club', 'picture', cat, SHARED)
  await settle()
  c.tick(3 * DAY)
  const ana = await member(ANA, c, [relay])
  ana.rooms.follow('club', OTHER)
  await settle()
  t.ok(ana.rooms.get('club', 'picture', SHARED))
  ana.rooms.unfollow('club')
  t.is(relay.sockets[1]._subs.size, 1)
})

test('bad frames are ignored, and the socket stays the app’s', async (t) => {
  const relay = new FakeRelay()
  const ana = await member(ANA, clock(NOW), [relay])
  const socket = relay.sockets[0]
  const sub = (relay.frames('REQ').at(-1) as any[])[1]
  for (const event of [null, {}, { kind: KIND, tags: [null] }]) {
    socket.raw(JSON.stringify(['EVENT', sub, event]))
  }
  socket.raw('not json')
  socket.raw('null')
  socket.raw('["OK","x",false,{"toString":1,"valueOf":1}]')
  socket.raw(JSON.stringify(['CLOSED', 'x', { toString: 1 }]))
  socket.raw('["CLOSED",{"toString":1},{"toString":1}]')
  await settle()
  t.ok(ana.paths.live())
  ana.paths.detach(relay.url)
  t.absent(socket.closed)
})

test('a reason that is not text is no reason', async (t) => {
  const relay = new FakeRelay()
  const ana = await member(ANA, clock(NOW), [relay])
  const sub = (relay.frames('REQ').at(-1) as any[])[1]
  relay.sockets[0].raw(JSON.stringify(['CLOSED', sub, { toString: 1, valueOf: 1 }]))
  await settle()
  t.absent(ana.paths.live())
})

test('a last time from when the clock was wrong is not trusted', async (t) => {
  let now = NOW + 30 * DAY
  const relay = new FakeRelay()
  const ana = await member(ANA, { now: () => now }, [relay])
  now = NOW
  relay.sockets[0].destroy()
  await settle()
  const boyan = await member(BOYAN, clock(NOW), [relay])
  boyan.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  ana.paths.attach(relay.url, relay.connect())
  await settle()
  t.is(picture(ana.rooms), 'a cat')
})

test('a room one relay says nothing about does not hold up the others', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const ana = await member(ANA, c, [relay])
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  relay.events = []
  const socket = relay.sockets[0]
  const onmessage = socket._onmessage
  const club = derive(OTHER, 'anypath room key').publicKey
  socket._onmessage = function (msg: any[]) {
    if (msg[0] === 'REQ' && msg[2].authors[0] === club) return
    onmessage.call(this, msg)
  }
  ana.rooms.follow('club', OTHER)
  await settle()
  t.is(relay.events.length, 0)
  c.tick(60_000)
  ana.paths.check()
  await settle()
  t.is(relay.events.length, 1)
})

test('what a relay makes up changes nothing', async (t) => {
  const relay = new FakeRelay()
  const ana = await member(ANA, clock(NOW), [relay])
  const sub = (relay.frames('REQ').at(-1) as any[])[1]
  ana.rooms.put('home', 'picture', cat, SHARED)
  const [ours] = ana.rooms.events('home')
  relay.sockets[0].raw(JSON.stringify(['EVENT', sub, { ...ours, id: 'made up' }]))
  await settle()
  t.is(picture(ana.rooms), 'a cat')
  t.alike(relay.events, [ours])
})

test('a slow relay is waited for while it keeps sending', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const boyan = await member(BOYAN, c, [relay])
  boyan.rooms.put('home', 'picture', cat, SHARED)
  boyan.rooms.put('home', 'profile', cat)
  await settle()
  const [one, two] = relay.events
  relay.events = []

  const ana = new Rooms(ANA, { now: c.now, shared: ['picture'] })
  const paths = new RoomRelays(ana, { now: c.now })
  ana.follow('home', SECRET)
  const socket = relay.connect()
  let sub = ''
  socket._onmessage = ([type, id]: any[]) => {
    if (type === 'REQ') sub = id
  }
  paths.attach(relay.url, socket)
  const first = sub
  for (const event of [one, two]) {
    c.tick(25_000)
    socket.raw(JSON.stringify(['EVENT', sub, event]))
    await settle()
    paths.check()
  }
  socket.raw(JSON.stringify(['EOSE', sub]))
  await settle()
  t.is(sub, first, 'asked once')
  t.is(ana.records('home').length, 2)
  t.ok(paths.live())
})

const LARGE = { most: 5000, each: 5000 }

function large(c: { now: () => number }, relay: FakeRelay) {
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  const paths = new RoomRelays(rooms, { now: c.now })
  rooms.follow('notes', SECRET)
  paths.attach(relay.url, relay.connect())
  return { rooms, paths }
}

test('a relay that answers with only its newest is asked for the older ones', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const phone = large(c, relay)
  await settle()
  for (let i = 0; i < 180; i++) {
    // Several in one second, across where an answer ends.
    if (i % 7 === 0) c.tick(1000)
    phone.rooms.put('notes', 'note ' + i, b4a.from('n' + i))
  }
  while (relay.events.length < 180) await settle()

  relay.most = 60
  const next = large(c, relay)
  const before = relay.frames('EVENT').length
  while (!next.paths.live()) await settle()
  t.is(next.rooms.records('notes').length, 180)
  t.is(relay.frames('EVENT').length, before, 'none is given back to it')
  t.is(relay.sockets[1]._subs.size, 1, 'only the one for what is new stays open')

  c.tick(1000)
  phone.rooms.put('notes', 'note 0', b4a.from('changed'))
  await settle()
  t.is(b4a.toString(next.rooms.get('notes', 'note 0')!.data), 'changed')
})

test('a relay that says the same for every page ends somewhere', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  const phone = large(c, relay)
  await settle()
  for (let i = 0; i < 60; i++) phone.rooms.put('notes', 'note ' + i, b4a.from('x'))
  while (relay.events.length < 60) await settle()

  const socket = relay.connect()
  let asked = 0
  socket._onmessage = ([type, id]: any[]) => {
    if (type !== 'REQ') return
    asked++
    for (const event of relay.events) socket.raw(JSON.stringify(['EVENT', id, event]))
    socket.raw(JSON.stringify(['EOSE', id]))
  }
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  const paths = new RoomRelays(rooms, { now: c.now })
  rooms.follow('notes', SECRET)
  paths.attach(relay.url, socket)
  while (!paths.live()) await settle()
  t.is(rooms.records('notes').length, 60)
  t.ok(asked <= 200)
})
