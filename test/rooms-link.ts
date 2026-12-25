import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import c from 'compact-encoding'
import Protomux from 'protomux'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import Rooms, { EACH, RECORD, label } from '../lib/rooms.ts'
import RoomLinks from '../lib/rooms-link.ts'
import { clock } from './fake.ts'

const NOW = 1_700_000_000_000
const SECRET = b4a.alloc(32, 1)
const OTHER = b4a.alloc(32, 2)
const SHARED = { shared: true }
const cat = b4a.from('a cat')

async function pair(t: any): Promise<[any, any]> {
  const a = new NoiseSecretStream(true)
  const b = new NoiseSecretStream(false)
  a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
  a.on('error', () => {})
  b.on('error', () => {})
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })
  await Promise.all([a.opened, b.opened])
  return [a, b]
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

function member(author: number, secrets: Record<string, Uint8Array> = { home: SECRET }) {
  const rooms = new Rooms(b4a.alloc(32, author), { now: clock(NOW).now, shared: ['picture'] })
  const links = new RoomLinks(rooms, (id) => secrets[id])
  for (const id of Object.keys(secrets)) rooms.follow(id, secrets[id])
  return { rooms, links, secrets }
}

const picture = (rooms: Rooms, id = 'home') => {
  const found = rooms.get(id, 'picture', SHARED)
  return found === null ? null : b4a.toString(found.data)
}

test('with no relay, both sides end up with the same records', async (t) => {
  const ana = member(3)
  const boyan = member(4)
  ana.rooms.put('home', 'picture', cat, SHARED)
  boyan.rooms.put('home', 'profile', b4a.from('boyan'))
  const [a, b] = await pair(t)
  ana.links.add(a)
  boyan.links.add(b)
  await settle()
  t.is(picture(boyan.rooms), 'a cat')
  t.is(ana.rooms.records('home').length, 2)
  t.is(ana.links.linked('home'), 1)

  boyan.rooms.put('home', 'picture', b4a.from('a dog'), SHARED)
  await settle()
  t.is(picture(ana.rooms), 'a dog', 'and a change goes at once')
})

test('a record in a slot we do not take comes once, not on every link', async (t) => {
  const now = clock(NOW).now
  const rooms = new Rooms(b4a.alloc(32, 3), { now, shared: ['picture'], own: ['card'] })
  const links = new RoomLinks(rooms, () => SECRET)
  rooms.follow('home', SECRET)
  const boyan = member(4)
  boyan.rooms.put('home', 'junk', b4a.alloc(RECORD))
  boyan.rooms.put('home', 'card', b4a.from('boyan'))

  const received = async () => {
    const [a, b] = await pair(t)
    links.add(a)
    boyan.links.add(b)
    await settle()
    return a.rawStream.bytesRead ?? a.rawBytesRead
  }
  t.ok((await received()) > RECORD)
  t.alike(
    rooms.records('home').map((r) => r.slot),
    ['card']
  )
  t.ok((await received()) < RECORD)
})

test('passed on through someone in the middle', async (t) => {
  const [ana, boyan, vera] = [member(3), member(4), member(5)]
  const [a, b1] = await pair(t)
  const [b2, v] = await pair(t)
  ana.links.add(a)
  boyan.links.add(b1)
  boyan.links.add(b2)
  vera.links.add(v)
  await settle()
  ana.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(picture(vera.rooms), 'a cat')
  t.is(vera.rooms.get('home', 'picture', SHARED)?.author, ana.rooms.publicKey)
})

test('someone outside the room gets nothing', async (t) => {
  const ana = member(3)
  const eve = member(4, { home: OTHER })
  ana.rooms.put('home', 'picture', cat, SHARED)
  const [a, b] = await pair(t)
  ana.links.add(a)
  eve.links.add(b)
  await settle()
  t.is(ana.links.linked('home'), 0)
  t.is(eve.rooms.records('home').length, 0)
})

test('sending back the name of a channel proves nothing', async (t) => {
  const ana = member(3)
  ana.rooms.put('home', 'picture', cat, SHARED)
  const [a, b] = await pair(t)
  const got: Uint8Array[] = []
  let closed = false
  const mux = Protomux.from(b)
  // Opens whatever it's asked for, and answers with the proof it was sent.
  mux.pair({ protocol: 'anypath/rooms/1' }, () => {})
  const name = label(
    label(SECRET, 'anypath room link'),
    'name ' + b4a.toString(a.handshakeHash, 'hex')
  )
  const channel = mux.createChannel({
    protocol: 'anypath/rooms/1',
    id: name,
    onclose: () => (closed = true)
  })
  const proof = channel.addMessage({ encoding: c.raw, onmessage: (d: Uint8Array) => proof.send(d) })
  for (let i = 0; i < 3; i++) {
    channel.addMessage({ encoding: c.raw, onmessage: (d: Uint8Array) => got.push(d) })
  }
  channel.open()
  ana.links.add(a)
  await settle()
  t.ok(closed)
  t.is(got.length, 0)
})

test('a room joined while linked starts at once, one left stops', async (t) => {
  const ana = member(3, { home: SECRET, club: OTHER })
  const boyan = member(4)
  ana.rooms.put('club', 'picture', cat, SHARED)
  const [a, b] = await pair(t)
  ana.links.add(a)
  boyan.links.add(b)
  await settle()
  t.is(ana.links.linked('club'), 0)
  boyan.secrets.club = OTHER
  boyan.rooms.follow('club', OTHER)
  await settle()
  t.is(picture(boyan.rooms, 'club'), 'a cat')
  boyan.rooms.unfollow('club')
  await settle()
  t.is(ana.links.linked('club'), 0)
  t.is(ana.links.linked('home'), 1)
})

test('rubbish from a member closes the room, not the link', async (t) => {
  const ana = member(3)
  const [a, b] = await pair(t)
  const key = label(SECRET, 'anypath room link')
  const hash = b4a.toString(b.handshakeHash, 'hex')
  let closed = false
  const channel = Protomux.from(b).createChannel({
    protocol: 'anypath/rooms/1',
    id: label(key, 'name ' + hash),
    onclose: () => (closed = true)
  })
  const [proof, , , event] = [0, 1, 2, 3].map(() =>
    channel.addMessage({ encoding: c.raw, onmessage: () => {} })
  )
  channel.open()
  ana.links.add(a)
  proof.send(label(key, 'b ' + hash))
  for (let i = 0; i < 10; i++) event.send(b4a.from('{"rubbish":' + i + '}'))
  await settle()
  t.ok(closed)
  t.absent(a.destroyed)
  t.is(ana.links.linked('home'), 0)
})

test('a link already closed is nothing, and breaks nothing after', async (t) => {
  const ana = member(3)
  const [a] = await pair(t)
  a.destroy()
  await settle()
  t.execution(() => ana.links.add(a))
  ana.secrets.club = OTHER
  t.execution(() => ana.rooms.follow('club', OTHER))
})

test('asked again and again, a record goes once', async (t) => {
  const ana = member(3)
  ana.rooms.put('home', 'profile', b4a.alloc(RECORD, 1))
  const [a, b] = await pair(t)
  const key = label(SECRET, 'anypath room link')
  const hash = b4a.toString(b.handshakeHash, 'hex')
  const channel = Protomux.from(b).createChannel({
    protocol: 'anypath/rooms/1',
    id: label(key, 'name ' + hash)
  })
  let got = 0
  let asks = 0
  const add = (fn: (d: Uint8Array) => void = () => {}) =>
    channel.addMessage({ encoding: c.raw, onmessage: fn })
  const proof = add()
  const have = add((d) => {
    const [[name]] = JSON.parse(b4a.toString(d))
    for (; asks < 200; asks++) want.send(b4a.from(JSON.stringify([name])))
  })
  const want = add()
  add(() => got++)
  channel.open()
  ana.links.add(a)
  proof.send(label(key, 'b ' + hash))
  for (let i = 0; i < 200; i++) have.send(b4a.from('[]'))
  await settle()
  t.is(asks, 200)
  t.is(got, 1)
})

test('more than fits the link at once still all arrives', async (t) => {
  const ana = member(3)
  const boyan = member(4)
  for (let i = 0; i < EACH; i++) ana.rooms.put('home', 'slot ' + i, b4a.alloc(RECORD, i))
  const [a, b] = await pair(t)
  ana.links.add(a)
  boyan.links.add(b)
  await settle()
  await settle()
  t.is(boyan.rooms.records('home').length, EACH)
})

test('records one side has no room for do not end the link', async (t) => {
  const ana = member(3)
  const boyan = member(4)
  for (const to of [ana, boyan]) {
    for (const author of [8, 9]) {
      const eve = member(author)
      const which = to === ana ? 'a' : 'b'
      for (let i = 0; i < EACH; i++) eve.rooms.put('home', which + i, b4a.from('x'))
      for (const event of eve.rooms.events('home')) to.rooms.take(event)
    }
  }
  const [a, b] = await pair(t)
  ana.links.add(a)
  boyan.links.add(b)
  await settle()
  boyan.rooms.put('home', 'picture', cat, SHARED)
  await settle()
  t.is(ana.links.linked('home'), 1)
  t.is(picture(ana.rooms), 'a cat')
  const ids = (m: typeof ana) =>
    m.rooms
      .events('home')
      .map((e) => e.id)
      .sort()
  t.alike(ids(ana), ids(boyan))
})

test('records that never come do not stop the rest being asked for', async (t) => {
  const ana = member(3)
  const [a, b] = await pair(t)
  const key = label(SECRET, 'anypath room link')
  const hash = b4a.toString(b.handshakeHash, 'hex')
  const channel = Protomux.from(b).createChannel({
    protocol: 'anypath/rooms/1',
    id: label(key, 'name ' + hash)
  })
  const boyan = member(4)
  boyan.rooms.put('home', 'picture', cat, SHARED)
  const [event] = boyan.rooms.events('home')
  const add = (fn: (d: Uint8Array) => void = () => {}) =>
    channel.addMessage({ encoding: c.raw, onmessage: fn })
  const proof = add()
  const have = add()
  add((d) => {
    if (!b4a.toString(d).includes(event.tags[0][1])) return
    events.send(b4a.from(JSON.stringify(event)))
  })
  const events = add()
  channel.open()
  ana.links.add(a)
  proof.send(label(key, 'b ' + hash))
  for (let i = 0; i < 3; i++) {
    const list = Array.from({ length: 300 }, (_, j) => ['n' + i + '-' + j, NOW / 1000, 'x'])
    have.send(b4a.from(JSON.stringify(list)))
  }
  have.send(b4a.from(JSON.stringify([[event.tags[0][1], event.created_at, event.id]])))
  await settle()
  t.is(picture(ana.rooms), 'a cat')
})

test('a channel opened again and again is turned down in the end', async (t) => {
  const ana = member(3)
  ana.rooms.put('home', 'picture', cat, SHARED)
  const [a, b] = await pair(t)
  const key = label(SECRET, 'anypath room link')
  const hash = b4a.toString(b.handshakeHash, 'hex')
  let opened = 0
  ana.links.add(a)
  await settle()
  for (let i = 0; i < 20; i++) {
    const channel = Protomux.from(b).createChannel({
      protocol: 'anypath/rooms/1',
      id: label(key, 'name ' + hash),
      onopen: () => opened++
    })
    for (let j = 0; j < 4; j++) channel.addMessage({ encoding: c.raw, onmessage: () => {} })
    channel.open()
    await new Promise((resolve) => setTimeout(resolve, 5))
    channel.close()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  t.ok(opened > 0 && opened < 10)
})

// One person's two devices, with room for `most`.
function devices(most: number) {
  return [0, 1].map(() => {
    const rooms = new Rooms(b4a.alloc(32, 3), { now: clock(NOW).now, most, each: most })
    rooms.follow('notes', SECRET)
    return { rooms, links: new RoomLinks(rooms, () => SECRET) }
  })
}

test('a room for thousands goes over a link, in several lists', async (t) => {
  const [phone, mac] = devices(5000)
  for (let i = 0; i < 600; i++) phone.rooms.put('notes', 'note ' + i, b4a.from('x'))
  const [a, b] = await pair(t)
  phone.links.add(a)
  mac.links.add(b)
  for (let i = 0; i < 100 && mac.rooms.records('notes').length < 600; i++) await settle()
  t.is(mac.rooms.records('notes').length, 600)
})

test('a room full of your own takes your new ones from another device', async (t) => {
  const [phone, mac] = devices(20)
  for (let i = 0; i < 20; i++) phone.rooms.put('notes', 'note ' + i, b4a.from('x'))
  for (const event of phone.rooms.events('notes')) mac.rooms.take(event)
  const [a, b] = await pair(t)
  phone.links.add(a)
  mac.links.add(b)
  await settle()
  phone.rooms.put('notes', 'new', b4a.from('x'))
  await settle()
  t.ok(mac.rooms.get('notes', 'new'))
  t.is(mac.rooms.records('notes').length, 20)
})
