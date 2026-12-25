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

function large(c: { now: () => number }, relay: FakeRelay, saved?: any) {
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE, state: saved?.rooms })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now, state: saved?.relays })
  const socket = relay.connect()
  paths.attach(relay.url, socket)
  return { rooms, paths, socket }
}

// A relay holding `count` notes, one every second unless `every` says.
async function full(c: ReturnType<typeof clock>, count: number, every = 1000) {
  const relay = new FakeRelay()
  const phone = large(c, new FakeRelay('wss://other.test'))
  for (let i = 0; i < count; i++) {
    c.tick(every)
    phone.rooms.put('notes', 'note ' + i, b4a.from('n' + i))
  }
  relay.events = phone.rooms.events('notes')
  return { relay, phone }
}

async function read(device: { paths: RoomRelays }) {
  for (let i = 0; i < 50 && !device.paths.live(); i++) await settle()
}

test('a relay that answers with only its newest is asked for the older ones', async (t) => {
  const c = clock(NOW)
  const { relay, phone } = await full(c, 180)
  relay.most = 60
  const next = large(c, relay)
  await read(next)
  t.is(next.rooms.records('notes').length, 180)
  t.is(relay.frames('EVENT').length, 0, 'none is given back to it')
  t.is(next.socket._subs.size, 1, 'only the one for what is new stays open')

  c.tick(1000)
  phone.rooms.put('notes', 'note 0', b4a.from('changed'))
  relay.inject(phone.rooms.event('notes', phone.rooms.events('notes')[0].tags[0][1])!)
  await settle()
  t.is(b4a.toString(next.rooms.get('notes', 'note 0')!.data), 'changed')
})

test('many written at once are all found again', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 180, 0)
  relay.most = 60
  const next = large(c, relay)
  await read(next)
  t.is(next.rooms.records('notes').length, 180)
})

test('an old one passed on meanwhile does not hide those between', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 180)
  relay.most = 60
  const [oldest] = relay.events
  const socket = relay.connect()
  const onmessage = socket._onmessage
  let first = true
  socket._onmessage = function (msg: any[]) {
    if (msg[0] === 'REQ' && first) {
      first = false
      this._push(['EVENT', msg[1], oldest])
    }
    onmessage.call(this, msg)
  }
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now })
  paths.attach(relay.url, socket)
  await read({ paths })
  t.is(rooms.records('notes').length, 180)
})

test('refused part of the way, it goes on from there', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 300)
  relay.most = 60
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now })
  const socket = relay.connect()
  const onmessage = socket._onmessage
  let left = 2
  let asked = 0
  socket._onmessage = function (msg: any[]) {
    if (msg[0] === 'REQ') {
      asked++
      if (left-- <= 0) return this._push(['CLOSED', msg[1], 'rate-limited: slow down'])
    }
    onmessage.call(this, msg)
  }
  paths.attach(relay.url, socket)
  await settle()
  t.is(relay.frames('EVENT').length, 0, 'what it holds is not known yet')
  for (let i = 0; i < 6 && rooms.records('notes').length < 300; i++) {
    left = 2
    c.tick(60_000)
    paths.check()
    await settle()
  }
  t.is(rooms.records('notes').length, 300)
  t.ok(paths.live())
  t.ok(asked < 14, 'without starting over: ' + asked)
})

test('a relay that ignores dates is not asked on and on', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 60)
  const socket = relay.connect()
  let asked = 0
  socket._onmessage = ([type, id]: any[]) => {
    if (type !== 'REQ') return
    asked++
    for (const event of relay.events) socket.raw(JSON.stringify(['EVENT', id, event]))
    socket.raw(JSON.stringify(['EOSE', id]))
  }
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now })
  paths.attach(relay.url, socket)
  await read({ paths })
  t.is(rooms.records('notes').length, 60)
  t.is(asked, 2)
})

test('kept between runs, a relay is asked only for what is recent', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 80)
  const one = large(c, relay)
  await read(one)
  const saved = JSON.parse(JSON.stringify({ rooms: one.rooms, relays: one.paths }))
  one.socket.destroy()
  await settle()

  const two = large(c, new FakeRelay('wss://not-yet.test'), saved)
  t.is(two.paths.stored(two.rooms.events('notes')[0]), 1, 'known with no connection')
  const again = large(c, relay, saved)
  again.rooms.put('notes', 'new', b4a.from('x'))
  await read(again)
  t.ok('since' in (relay.frames('REQ')[0] as any[])[2])
  t.is(relay.frames('EVENT').length, 1, 'only the new one goes')
})

test('a read cut short is made up for once it is back', async (t) => {
  const c = clock(NOW)
  const { relay, phone } = await full(c, 60)
  relay.most = 60
  const next = large(c, relay)
  await read(next)
  next.socket.destroy()
  await settle()

  for (let i = 0; i < 200; i++) {
    c.tick(1000)
    phone.rooms.put('notes', 'later ' + i, b4a.from('x'))
  }
  relay.events = phone.rooms.events('notes')
  const cut = relay.connect()
  const onmessage = cut._onmessage
  let asked = 0
  cut._onmessage = function (msg: any[]) {
    if (msg[0] !== 'REQ' || ++asked === 1) onmessage.call(this, msg)
  }
  next.paths.attach(relay.url, cut)
  await settle()
  t.ok(next.rooms.records('notes').length < 260)
  cut.destroy()
  await settle()

  next.paths.attach(relay.url, relay.connect())
  await read(next)
  t.is(next.rooms.records('notes').length, 260)
})

test('older ones another device gave late are found below those we have', async (t) => {
  const c = clock(NOW)
  const { relay, phone } = await full(c, 100)
  const late = relay.events
  const { relay: recent } = await full(c, 0)
  const mac = large(c, recent)
  for (let i = 0; i < 70; i++) {
    c.tick(1000)
    mac.rooms.put('notes', 'mac ' + i, b4a.from('x'))
  }
  relay.events = mac.rooms.events('notes')
  relay.most = 60
  const next = large(c, relay)
  await read(next)
  next.socket.destroy()
  await settle()

  relay.events = [...late, ...relay.events]
  t.is(phone.rooms.records('notes').length, 100)
  next.paths.attach(relay.url, relay.connect())
  await read(next)
  t.is(next.rooms.records('notes').length, 170)
})

test('a page closed once it was sent is read again, and those after it', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 300)
  relay.most = 60
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now })
  const socket = relay.connect()
  const push = socket._push
  let ends = 0
  socket._push = function (msg: any) {
    push.call(this, msg[0] === 'EOSE' && ++ends === 2 ? ['CLOSED', msg[1], 'error: timeout'] : msg)
  }
  paths.attach(relay.url, socket)
  await read({ paths })
  c.tick(60_000)
  paths.check()
  await settle()
  await read({ paths })
  t.is(rooms.records('notes').length, 300)
})

test('a page no relay serves holds back only its own room', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 80)
  relay.most = 60
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  rooms.follow('other', OTHER)
  const paths = new RoomRelays(rooms, { now: c.now })
  const socket = relay.connect()
  const onmessage = socket._onmessage
  socket._onmessage = function (msg: any[]) {
    if (msg[0] === 'REQ' && msg[2].until !== undefined) {
      return this._push(['CLOSED', msg[1], 'unsupported: until'])
    }
    onmessage.call(this, msg)
  }
  rooms.put('other', 'before', b4a.from('x'))
  paths.attach(relay.url, socket)
  await settle()
  t.ok(paths.live())
  rooms.put('other', 'after', b4a.from('x'))
  rooms.put('notes', 'new', b4a.from('x'))
  await settle()
  t.is(relay.frames('EVENT').length, 3)
})

test('with the records it held gone, or a room new, everything is asked for', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 80)
  const one = large(c, relay)
  await read(one)
  const relays = JSON.parse(JSON.stringify(one.paths))
  const saved = JSON.parse(JSON.stringify(one.rooms))
  one.socket.destroy()
  await settle()
  c.tick(3 * DAY)

  const lost = large(c, relay, { rooms: {}, relays })
  await read(lost)
  t.is(lost.rooms.records('notes').length, 80)
  lost.socket.destroy()
  await settle()

  const rooms = new Rooms(ANA, { now: c.now, ...LARGE, state: saved })
  rooms.follow('notes', SECRET)
  rooms.follow('other', OTHER)
  const paths = new RoomRelays(rooms, { now: c.now, state: relays })
  const socket = relay.connect()
  paths.attach(relay.url, socket)
  await read({ paths })
  t.absent(socket.received.some((f: any[]) => f[0] === 'REQ' && f[2].since !== undefined))
})

test('a relay that closes what it answered is not read over and over', async (t) => {
  const c = clock(NOW)
  const { relay } = await full(c, 180)
  relay.most = 60
  const rooms = new Rooms(ANA, { now: c.now, ...LARGE })
  rooms.follow('notes', SECRET)
  const paths = new RoomRelays(rooms, { now: c.now })
  const socket = relay.connect()
  const push = socket._push
  let asked = 0
  socket._push = function (msg: any) {
    push.call(this, msg)
    if (msg[0] === 'EOSE') push.call(this, ['CLOSED', msg[1], 'error: idle'])
  }
  const onmessage = socket._onmessage
  socket._onmessage = function (msg: any[]) {
    if (msg[0] === 'REQ' && msg[2].since === undefined) asked++
    onmessage.call(this, msg)
  }
  paths.attach(relay.url, socket)
  for (let i = 0; i < 5; i++) await settle()
  const once = asked
  for (let i = 0; i < 3; i++) {
    c.tick(60_000)
    paths.check()
    await settle()
  }
  t.is(rooms.records('notes').length, 180)
  t.is(asked, once, 'read in full once')
  rooms.put('notes', 'new', b4a.from('x'))
  await settle()
  t.is(relay.frames('EVENT').length, 1)
})

test('two on one socket each get their own answers', async (t) => {
  const c = clock(NOW)
  const { relay, phone } = await full(c, 180)
  relay.most = 60
  const ana = await member(ANA, c, [relay])
  ana.rooms.unfollow('home')
  ana.rooms.follow('home', OTHER)
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()

  const socket = relay.connect()
  const boyan = new Rooms(BOYAN, { now: c.now, shared: ['picture'] })
  boyan.follow('home', OTHER)
  const one = new RoomRelays(boyan, { now: c.now })
  const device = large(c, new FakeRelay('wss://away.test'))
  device.socket.destroy()
  await settle()
  const many = new RoomRelays(device.rooms, { now: c.now })
  one.attach(relay.url, socket)
  many.attach(relay.url, socket)
  await read({ paths: many })
  t.is(device.rooms.records('notes').length, phone.rooms.records('notes').length)
  t.is(picture(boyan), 'a cat')
  c.tick(1000)
  ana.rooms.put('home', 'picture', b4a.from('a dog'), SHARED)
  await settle()
  t.is(picture(boyan), 'a dog', 'and what is new')
})

test('why a relay refuses is there to say, until it takes one', async (t) => {
  const c = clock(NOW)
  const relay = new FakeRelay()
  relay.refuse = 'blocked: not on the list'
  const ana = await member(ANA, c, [relay])
  t.is(ana.paths.refusal(relay.url), null)
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(ana.paths.refusal(relay.url), 'blocked: not on the list')
  ana.paths.detach(relay.url)
  ana.paths.attach(relay.url, relay.connect())
  await settle()
  t.is(ana.paths.refusal(relay.url), 'blocked: not on the list', 'and once back')
  relay.refuse = null
  c.tick(1000)
  ana.rooms.put('home', 'picture', b4a.from('a dog'), SHARED)
  await settle()
  t.is(ana.paths.refusal(relay.url), null)
})
