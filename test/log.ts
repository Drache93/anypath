import test from 'brittle'
import b4a from 'b4a'
import c from 'compact-encoding'
import EventEmitter from 'bare-events'
import Corestore from 'corestore'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import LogCarrier, { LOGS, logKey } from '../lib/log.ts'
import { FakeStore, FakeCore } from './fake.ts'
import type { Incoming, Sent } from '../lib/types.ts'

// One device: its own store, secret and key pair, and a log carrier.
async function device(t: any, name: string, opts = {}) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const keyPair = NoiseSecretStream.keyPair()
  const carrier = new LogCarrier(store, b4a.alloc(32, name), { name: 'p2p', answer: 10, ...opts })
  return { store, keyPair, carrier, key: b4a.toString(keyPair.publicKey, 'hex') }
}

type Device = Awaited<ReturnType<typeof device>>

// Two devices in range: one encrypted connection, handed to both carriers.
async function connect(a: Device, b: Device, link?: string) {
  const x = new NoiseSecretStream(true, null, { keyPair: a.keyPair })
  const y = new NoiseSecretStream(false, null, { keyPair: b.keyPair })
  for (const s of [x, y, x.rawStream, y.rawStream]) s.on('error', () => {})
  x.rawStream.pipe(y.rawStream).pipe(x.rawStream)
  await Promise.all([x.opened, y.opened])
  a.carrier.add(x as never, undefined, { link })
  b.carrier.add(y as never, undefined, { link })
  return () => {
    x.destroy()
    y.destroy()
  }
}

// Two people who met: each follows the other's log, in a conversation each
// calls by their own id for the other.
async function meet(a: Device, b: Device) {
  a.carrier.follow('b', { logs: [], devices: [b.key] })
  b.carrier.follow('a', { logs: [], devices: [a.key] })
  const [mineA, mineB] = await Promise.all([a.carrier.mine('b'), b.carrier.mine('a')])
  // Only now are both logs known: each follows the other's.
  a.carrier.follow('b', { logs: [mineB], devices: [b.key] })
  b.carrier.follow('a', { logs: [mineA], devices: [a.key] })
  await Promise.all([a.carrier.ready(), b.carrier.ready()])
}

function to(id: string) {
  return { channel: false, addresses: { p2p: [id] } }
}

function next(emitter: any, name: string, test = (_: any) => true): Promise<any> {
  return new Promise((resolve) => {
    const on = (value: any) => {
      if (!test(value)) return
      emitter.off(name, on)
      resolve(value)
    }
    emitter.on(name, on)
  })
}

test('a message goes into your log and arrives by replication, delivered', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)

  t.is(a.carrier.reaches(to('b')), 'now')
  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  const sent = a.carrier.send(to('b'), { text: 'on the bus?' })
  t.is(sent.state, 'sending')
  t.is(sent.address, 'b')

  const msg = await arrived
  t.is(msg.from, 'a', 'from the conversation as they call it')
  t.is(msg.text, 'on the bus?')
  t.is(msg.via, 'p2p')
  t.alike(
    msg.proof,
    { kind: 'key', key: (await a.carrier.mine('b')).key },
    'proven by the log only their device writes'
  )
  t.is((await delivered).id, sent.id)
  hangUp()
})

test('written while apart, it goes once the phones are close', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)

  t.is(a.carrier.reaches(to('b')), 'maybe', 'not in range, but it will go')
  const sends = [
    a.carrier.send(to('b'), { text: 'see you at the gate' }),
    a.carrier.send(to('b'), { text: 'row 12', action: 'sits in' })
  ]
  await new Promise((resolve) => setTimeout(resolve, 50))
  let count = 0
  const delivered = next(a.carrier, 'sent', (s) => s.state === 'delivered' && ++count === 2)

  const got: Incoming[] = []
  const both = new Promise<void>((resolve) =>
    b.carrier.on('message', (m) => {
      if (got.push(m as Incoming) === 2) resolve()
    })
  )
  const hangUp = await connect(a, b)
  await both
  t.alike(
    got.map((m) => [m.text, m.action]),
    [
      ['see you at the gate', undefined],
      ['row 12', 'sits in']
    ]
  )
  await delivered
  t.alike(
    sends.map((s) => s.state),
    ['delivered', 'delivered'],
    'two sends back to back each know their place'
  )
  hangUp()
})

// A room: everyone follows everyone's log, in a conversation all call 'room'.
async function room(devices: Device[]) {
  for (const d of devices) d.carrier.follow('room', { logs: [], devices: [] })
  const logs = await Promise.all(devices.map((d) => d.carrier.mine('room')))
  for (const [i, d] of devices.entries()) {
    d.carrier.follow('room', {
      logs: logs.filter((_, j) => j !== i),
      devices: devices.filter((_, j) => j !== i).map((other) => other.key)
    })
  }
  await Promise.all(devices.map((d) => d.carrier.ready()))
}

test('in a room, messages spread through whoever is near: a and c never meet', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  const c = await device(t, 'c')
  await room([a, b, c])

  const sent = a.carrier.send(to('room'), { text: 'anyone up front?' })
  const atB: Promise<Incoming> = next(b.carrier, 'message')
  const offAB = await connect(a, b)
  t.is((await atB).text, 'anyone up front?')
  offAB()

  const atC: Promise<Incoming> = next(c.carrier, 'message')
  const offBC = await connect(b, c)
  const got = await atC
  t.is(got.text, 'anyone up front?', "through b's copy of a's log")
  t.is(got.from, 'room')
  offBC()
  t.is(sent.state, 'delivered')
})

test("someone's devices in passing: what one got, the others get", async (t) => {
  const friend = await device(t, 'friend')
  const phone = await device(t, 'phone')
  const laptop = await device(t, 'laptop')
  await room([friend, phone, laptop])

  const offFriend = await connect(friend, phone)
  const atPhone = next(phone.carrier, 'message')
  friend.carrier.send(to('room'), { text: 'home at 6' })
  await atPhone
  offFriend()

  const atLaptop: Promise<Incoming> = next(laptop.carrier, 'message')
  const offLaptop = await connect(phone, laptop)
  t.is((await atLaptop).text, 'home at 6')
  offLaptop()
})

test('what your own other device wrote carries no proof of anyone', async (t) => {
  const phone = await device(t, 'phone')
  const laptop = await device(t, 'laptop')
  const friend = await device(t, 'friend')
  for (const d of [phone, laptop, friend]) d.carrier.follow('chat', { logs: [], devices: [] })
  const [p, l, f] = await Promise.all([phone, laptop, friend].map((d) => d.carrier.mine('chat')))
  phone.carrier.follow('chat', {
    logs: [{ ...l, own: true }, f],
    devices: [friend.key],
    own: [laptop.key]
  })
  laptop.carrier.follow('chat', {
    logs: [{ ...p, own: true }, f],
    devices: [friend.key],
    own: [phone.key]
  })
  await Promise.all([phone, laptop].map((d) => d.carrier.ready()))

  const atLaptop: Promise<Incoming> = next(laptop.carrier, 'message')
  const off = await connect(phone, laptop)
  phone.carrier.send(to('chat'), { text: 'landed' })
  const msg = await atLaptop
  t.is(msg.text, 'landed')
  t.is(msg.proof, undefined)
  off()
})

test('relayed by your own laptop, delivered once their answer comes back through it', async (t) => {
  const phone = await device(t, 'phone')
  const laptop = await device(t, 'laptop')
  const friend = await device(t, 'friend')
  for (const d of [phone, laptop, friend]) d.carrier.follow('chat', { logs: [], devices: [] })
  const [p, l, f] = await Promise.all([phone, laptop, friend].map((d) => d.carrier.mine('chat')))
  // Your laptop is yours, not theirs: it carries, but having it isn't
  // delivered.
  phone.carrier.follow('chat', { logs: [l, f], devices: [friend.key], own: [laptop.key] })
  laptop.carrier.follow('chat', { logs: [p, f], devices: [friend.key], own: [phone.key] })
  friend.carrier.follow('chat', { logs: [p, l], devices: [phone.key, laptop.key] })
  await Promise.all([phone, laptop, friend].map((d) => d.carrier.ready()))

  const sent = phone.carrier.send(to('chat'), { text: 'landed' })
  const relayed = next(phone.carrier, 'sent', (s) => s.state === 'relayed')
  const offA = await connect(phone, laptop)
  await relayed

  const atFriend = next(friend.carrier, 'message')
  const offB = await connect(laptop, friend)
  await atFriend

  const delivered = next(phone.carrier, 'sent', (s) => s.state === 'delivered')
  await delivered
  t.is(sent.state, 'delivered', "the friend's answer, carried back by the laptop")
  offA()
  offB()
})

test('read once: what was read last run does not come again', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  const arrived = next(b.carrier, 'message')
  a.carrier.send(to('b'), { text: 'one' })
  await arrived
  hangUp()

  const state = b.carrier.toJSON()
  t.is(Object.values(state.positions)[0], 1)
  await b.carrier.close()

  const again = new LogCarrier(b.store, b4a.alloc(32, 'b'), { name: 'p2p', state })
  const mineA = await a.carrier.mine('b')
  let heard = 0
  again.on('message', () => heard++)
  again.follow('a', { logs: [mineA], devices: [a.key] })
  await again.ready()
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(heard, 0)
})

test('too long fails at once; someone not followed fails with a reason', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)

  const long = a.carrier.send(to('b'), { text: 'x'.repeat(5000) })
  t.is(long.state, 'failed')
  t.is(long.reason, 'TOO_LONG')
  const stranger = a.carrier.send(to('z'), { text: 'hi' })
  t.is(stranger.reason, 'NOT_FOLLOWED')
  t.is(a.carrier.reaches(to('z')), 'no')
})

test('connected devices are its peers', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  t.absent(a.carrier.live())
  const hangUp = await connect(a, b)
  t.ok(a.carrier.live())
  t.alike(
    a.carrier.peers().map((p) => p.address),
    [b.key]
  )
  const gone = next(a.carrier, 'update', () => !a.carrier.live())
  hangUp()
  await gone
  t.absent(a.carrier.live())
})

test('a store closed before a conversation is ready is no error', async (t) => {
  const store = new Corestore(await t.tmp())
  const carrier = new LogCarrier(store, b4a.alloc(32, 'a'))
  carrier.follow('b', { logs: [], devices: [] })
  await store.close()
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.pass('nothing thrown')
})

test('the key a log is encrypted with never changes', (t) => {
  t.is(
    b4a.toString(logKey(b4a.alloc(32, 1), 'conversation'), 'hex'),
    'bcec6e5e44adb96681ea177bf2a1d10c659377388e3974d0d861d332ddc4d5f8'
  )
})

test("a stranger's link carries none of your logs, even if they know the keys", async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  const stranger = await device(t, 'stranger')
  await meet(a, b)
  // The stranger somehow has the keys of a's log, and calls a a device.
  stranger.carrier.follow('a', { logs: [await a.carrier.mine('b')], devices: [a.key] })
  await stranger.carrier.ready()
  let heard = 0
  stranger.carrier.on('message', () => heard++)

  a.carrier.send(to('b'), { text: 'just us' })
  const hangUp = await connect(a, stranger)
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.is(heard, 0)
  hangUp()
})

test('a link whose device the app proved carries its logs, and its having them is delivered', async (t) => {
  // No answers in time: delivered can only come from the upload.
  const a = await device(t, 'a', { answer: 60_000 })
  const b = await device(t, 'b', { answer: 60_000 })
  await meet(a, b)
  // The link's own keys are fresh each time; the app proved who is behind it.
  const x = new NoiseSecretStream(true, null)
  const y = new NoiseSecretStream(false, null)
  for (const s of [x, y, x.rawStream, y.rawStream]) s.on('error', () => {})
  x.rawStream.pipe(y.rawStream).pipe(x.rawStream)
  await Promise.all([x.opened, y.opened])
  a.carrier.add(x as never, b.keyPair.publicKey)
  b.carrier.add(y as never, a.keyPair.publicKey)

  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  const sent = a.carrier.send(to('b'), { text: 'fresh keys' })
  t.is((await arrived).text, 'fresh keys')
  t.is((await delivered).id, sent.id)
  await Promise.all([a.carrier.close(), b.carrier.close()])
  x.destroy()
  y.destroy()
})

test('a message says which kind of link carried it, both ways', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const waiting = a.carrier.send(to('b'), { text: 'one' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.absent(waiting.link, 'nothing carried it yet')

  // Each link in turn, with the other gone.
  for (const link of ['bluetooth', 'internet']) {
    const arrived: Promise<Incoming> = next(b.carrier, 'message')
    const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
    if (link === 'internet') a.carrier.send(to('b'), { text: 'two' })
    const hangUp = await connect(a, b, link)
    t.is((await arrived).link, link)
    t.is((await delivered).link, link)
    const gone = next(a.carrier, 'update', () => !a.carrier.live())
    hangUp()
    await gone
  }
})

test('with two links up, a message says one of them', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUps = [await connect(a, b, 'bluetooth'), await connect(a, b, 'internet')]
  const names = ['bluetooth', 'internet']
  for (const text of ['one', 'two', 'three']) {
    const arrived: Promise<Incoming> = next(b.carrier, 'message')
    const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
    a.carrier.send(to('b'), { text })
    t.ok(names.includes((await arrived).link!))
    t.ok(names.includes((await delivered).link!))
  }
  for (const hangUp of hangUps) hangUp()
})

// A link as the carrier sees it, for cores that move no blocks themselves.
function wire(key: string) {
  return Object.assign(new EventEmitter(), { remotePublicKey: b4a.from(key, 'hex') })
}

test('a block read before its download is said still says its link', async (t) => {
  const cores = new Map<string, FakeCore>()
  const carrier = new LogCarrier(new FakeStore('b', cores), b4a.alloc(32, 'b'), { answer: 60_000 })
  const theirs = new FakeCore(b4a.alloc(32, 7))
  const log = b4a.toString(theirs.key, 'hex')
  cores.set(log, theirs)
  // What Ana writes, in the shape her own carrier gives it.
  const ana = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { answer: 60_000 })
  ana.follow('b', { logs: [], devices: [] })
  const mine = core(cores, (await ana.mine('b')).key)
  const written = next(ana, 'update', () => mine.length === 1)
  ana.send(fake('b'), { text: 'hi' })
  await written

  const stream = wire('ff')
  carrier.add(stream as never, undefined, { link: 'bluetooth' })
  carrier.follow('a', { logs: [{ key: log, encryption: '00'.repeat(32) }], devices: ['ff'] })
  await carrier.ready()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const arrived: Promise<Incoming> = next(carrier, 'message')
  theirs.append(mine.blocks[0]!)
  await new Promise((resolve) => setTimeout(resolve, 0))
  theirs.emit('download', 0, 1, { stream })
  t.is((await arrived).link, 'bluetooth')
  await Promise.all([ana.close(), carrier.close()])
})

test('a block that went before its append was done is delivered, with its link', async (t) => {
  const cores = new Map<string, FakeCore>()
  const carrier = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { answer: 60_000 })
  carrier.follow('b', { logs: [], devices: ['ff'] })
  const mine = core(cores, (await carrier.mine('b')).key)
  const stream = wire('ff')
  carrier.add(stream as never, undefined, { link: 'internet' })
  mine.once('append', () => mine.emit('upload', 0, 1, { stream }))
  const delivered: Promise<Sent> = next(carrier, 'sent', (s) => s.state === 'delivered')
  carrier.send(fake('b'), { text: 'hi' })
  t.is((await delivered).link, 'internet')
  await carrier.close()
})

test('passed on by a device of your own, it keeps the link it first went over', async (t) => {
  const cores = new Map<string, FakeCore>()
  const carrier = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { answer: 60_000 })
  carrier.follow('b', { logs: [], devices: ['ff'], own: ['ee', 'dd'] })
  const mine = core(cores, (await carrier.mine('b')).key)
  const [laptop, tablet] = [wire('ee'), wire('dd')]
  carrier.add(laptop as never, undefined, { link: 'internet' })
  carrier.add(tablet as never, undefined, { link: 'bluetooth' })
  const written = next(carrier, 'update', () => mine.length === 1)
  const sent = carrier.send(fake('b'), { text: 'hi' })
  await written
  mine.emit('upload', 0, 1, { stream: laptop })
  mine.emit('upload', 0, 1, { stream: tablet })
  t.is(sent.state, 'relayed')
  t.is(sent.link, 'internet')
  await carrier.close()
})

test('a link the app gave no name has none', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  a.carrier.send(to('b'), { text: 'hi' })
  t.absent('link' in (await arrived))
  t.absent('link' in (await delivered))
  hangUp()
})

test('sent before a restart, delivered after it under the same id', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const sent = a.carrier.send(to('b'), { text: 'before' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const state = a.carrier.toJSON()
  await a.carrier.close()

  const again = new LogCarrier(a.store, b4a.alloc(32, 'a'), { name: 'p2p', state, answer: 10 })
  again.follow('b', { logs: [await b.carrier.mine('a')], devices: [b.key] })
  await again.ready()
  a.carrier = again
  const delivered: Promise<Sent> = next(again, 'sent', (s) => s.state === 'delivered')
  const hangUp = await connect(a, b)
  t.is((await delivered).id, sent.id)
  t.alike(again.toJSON().sent, {}, 'nothing left waiting')
  hangUp()
})

test('ids are the log and index: the same message read twice has one id', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  const arrived: Promise<Incoming & { id: string }> = next(b.carrier, 'message')
  a.carrier.send(to('b'), { text: 'one' })
  const msg = await arrived
  t.is(msg.id, (await a.carrier.mine('b')).key + ':0')
  hangUp()
})

// Two devices on in-memory stores sharing cores, as if always in range.
function fakes(opts = {}) {
  const cores = new Map<string, FakeCore>()
  const a = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { answer: 10, ...opts })
  const b = new LogCarrier(new FakeStore('b', cores), b4a.alloc(32, 'b'), { answer: 10, ...opts })
  return { a, b, cores }
}

async function pair(a: LogCarrier, b: LogCarrier) {
  a.follow('b', { logs: [], devices: ['bb'] })
  b.follow('a', { logs: [], devices: ['aa'] })
  const [mineA, mineB] = await Promise.all([a.mine('b'), b.mine('a')])
  a.follow('b', { logs: [mineB], devices: ['bb'] })
  b.follow('a', { logs: [mineA], devices: ['aa'] })
  await Promise.all([a.ready(), b.ready()])
  return { mineA, mineB }
}

function core(cores: Map<string, FakeCore>, key: string): FakeCore {
  return cores.get(key)!
}

function fake(peer: string) {
  return { channel: false, addresses: { log: [peer] } }
}

test('a block that will not come is read again later, never passed over', async (t) => {
  const { a, b, cores } = fakes()
  const { mineA } = await pair(a, b)
  const log = core(cores, mineA.key)
  log.failGets = 1

  const got: string[] = []
  b.on('message', (m) => got.push((m as Incoming).text))
  a.send(fake('b'), { text: 'one' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.alike(got, [], 'the read failed')
  a.send(fake('b'), { text: 'two' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.alike(got, ['one', 'two'], 'the next append reads from where it stopped')
})

test('a log rolled back by a restored store is not written to', async (t) => {
  const { a, b, cores } = fakes()
  const { mineA } = await pair(a, b)
  a.send(fake('b'), { text: 'one' })
  a.send(fake('b'), { text: 'two' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const state = a.toJSON()
  core(cores, mineA.key).truncate(1)

  const again = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { state })
  again.follow('b', { logs: [], devices: ['bb'] })
  const failed: Promise<Sent> = next(again, 'sent')
  const sent = again.send(fake('b'), { text: 'three' })
  t.is((await failed).reason, 'STALE_LOG')
  t.is(sent.state, 'failed')
  t.is(core(cores, mineA.key).length, 1, 'nothing written over what the others have')
})

test('answers come once for all read meanwhile', async (t) => {
  const { a, b, cores } = fakes()
  const { mineB } = await pair(a, b)
  let delivered = 0
  const all = new Promise<void>((resolve) =>
    a.on('sent', (s) => {
      if ((s as Sent).state === 'delivered' && ++delivered === 3) resolve()
    })
  )
  for (const text of ['one', 'two', 'three']) a.send(fake('b'), { text })
  await all
  t.is(core(cores, mineB.key).length, 1, 'one answer for three messages')
})

test('a message written while an answer waits carries it', async (t) => {
  const { a, b, cores } = fakes({ answer: 10_000 })
  const { mineB } = await pair(a, b)
  const delivered: Promise<Sent> = next(a, 'sent', (s) => s.state === 'delivered')
  const arrived = next(b, 'message')
  a.send(fake('b'), { text: 'there?' })
  await arrived
  b.send(fake('a'), { text: 'yes' })
  await delivered
  t.is(core(cores, mineB.key).length, 1, 'no answer of its own')
  await Promise.all([a.close(), b.close()])
})

test('a log past its caps is read no further', async (t) => {
  const { a, b } = fakes({ maxEntries: 1 })
  await pair(a, b)
  const got: string[] = []
  b.on('message', (m) => got.push((m as Incoming).text))
  const full = next(b, 'full')
  a.send(fake('b'), { text: 'one' })
  a.send(fake('b'), { text: 'two' })
  t.is(await full, 'a')
  t.alike(got, ['one'])
})

test('a time from the future is taken as now', async (t) => {
  const cores = new Map<string, FakeCore>()
  const a = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), {
    now: () => 10_000_000
  })
  const b = new LogCarrier(new FakeStore('b', cores), b4a.alloc(32, 'b'), { now: () => 1000 })
  await pair(a, b)
  const arrived: Promise<Incoming> = next(b, 'message')
  a.send(fake('b'), { text: 'from tomorrow' })
  t.is((await arrived).at, 1000)
  await Promise.all([a.close(), b.close()])
})

test('more logs than a conversation holds is refused', (t) => {
  const { a } = fakes()
  const logs = Array.from({ length: LOGS }, (_, i) => ({
    key: b4a.toString(b4a.alloc(32, i + 1), 'hex'),
    encryption: b4a.toString(b4a.alloc(32), 'hex')
  }))
  t.exception(() => a.follow('room', { logs, devices: [] }), /TOO_MANY_LOGS/)
  a.follow('room', { logs: logs.slice(1), devices: [] })
  t.pass('one for each device but yours fits')
})

test('ending a conversation with purge deletes its logs and what was kept of it', async (t) => {
  const { a, b, cores } = fakes()
  const { mineA, mineB } = await pair(a, b)
  a.send(fake('b'), { text: 'bye' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  await a.unfollow('b', { purge: true })
  t.ok(core(cores, mineA.key).purged, 'your log')
  t.ok(core(cores, mineB.key).purged, 'and your copy of theirs')
  t.alike(a.toJSON(), { positions: {}, written: {}, answered: {}, sent: {} })
  t.is(a.send(fake('b'), { text: 'hi' }).reason, 'NOT_FOLLOWED')
})

test('prune deletes conversations started and never kept, such as a meeting cut short', async (t) => {
  const { a, b, cores } = fakes()
  await pair(a, b)
  a.follow('meeting', { logs: [], devices: [] })
  const meeting = await a.mine('meeting')
  await a.prune(['b'])
  t.ok(core(cores, meeting.key).purged)
  t.alike(Object.keys(a.toJSON().written), ['b'])
})

test('prune after a restart finds what an earlier run started', async (t) => {
  const cores = new Map<string, FakeCore>()
  const first = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'))
  first.follow('meeting', { logs: [], devices: [] })
  const meeting = await first.mine('meeting')
  const state = first.toJSON()
  await first.close()

  const again = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { state })
  await again.prune([])
  t.ok(core(cores, meeting.key).purged)
  t.alike(again.toJSON().written, {})
})

test('a block that will not come is tried again a while later', async (t) => {
  const { a, b, cores } = fakes({ timeout: 20 })
  const { mineA } = await pair(a, b)
  core(cores, mineA.key).failGets = 1
  const arrived: Promise<Incoming> = next(b, 'message')
  a.send(fake('b'), { text: 'only one' })
  t.is((await arrived).text, 'only one', 'with nothing appended after it')
  await Promise.all([a.close(), b.close()])
})

test("your other device's answer is not delivered", async (t) => {
  const cores = new Map<string, FakeCore>()
  const phone = new LogCarrier(new FakeStore('phone', cores), b4a.alloc(32, 'p'), { answer: 10 })
  const laptop = new LogCarrier(new FakeStore('laptop', cores), b4a.alloc(32, 'l'), { answer: 10 })
  phone.follow('chat', { logs: [], devices: ['ff'] })
  laptop.follow('chat', { logs: [], devices: ['ff'] })
  const [p, l] = await Promise.all([phone.mine('chat'), laptop.mine('chat')])
  phone.follow('chat', { logs: [{ ...l, own: true }], devices: ['ff'], own: ['ll'] })
  laptop.follow('chat', { logs: [{ ...p, own: true }], devices: ['ff'], own: ['pp'] })

  const answered = next(laptop, 'update', () => core(cores, l.key).length > 0)
  const sent = phone.send(fake('chat'), { text: 'mine' })
  await answered
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(sent.state, 'sending', 'your laptop has it, the friend may not')
  await Promise.all([phone.close(), laptop.close()])
})

test('data for the app goes by replication, proven like a message', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  t.is(a.carrier.caps.data, true)

  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  a.carrier.send(to('b'), { text: '', data: { type: 'ekho/keys', body: '{"seq":1}' } })
  const msg = await arrived
  t.is(msg.text, '')
  t.alike(msg.data, { type: 'ekho/keys', body: '{"seq":1}' })
  t.alike(msg.proof, { kind: 'key', key: (await a.carrier.mine('b')).key })
  hangUp()
})

test('data too long for an entry fails at once', async (t) => {
  const a = await device(t, 'a', { max: 100 })
  const b = await device(t, 'b')
  await meet(a, b)
  const sent = a.carrier.send(to('b'), { text: '', data: { type: 't', body: 'x'.repeat(101) } })
  t.is(sent.reason, 'TOO_LONG')
})

test('data goes instead of a line, not beside one', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  a.carrier.send(to('b'), { text: 'hello', data: { type: 't', body: 'x' } })
  const msg = await arrived
  t.is(msg.text, '')
  t.alike(msg.data, { type: 't', body: 'x' })
  hangUp()
})

test('a message names the one it answers, by the name both ends have for it', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  const hangUp = await connect(a, b)
  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  a.carrier.send(to('b'), { text: 'on the bus?' })
  const asked = await arrived
  t.is((await delivered).ref, asked.id, 'the sender learns its name')
  t.absent('answering' in asked)

  const answer: Promise<Incoming> = next(a.carrier, 'message')
  b.carrier.send(to('a'), { text: 'yes', answering: asked.id })
  const yes = await answer
  t.is(yes.text, 'yes')
  t.is(yes.answering, asked.id)

  const long: Promise<Incoming> = next(a.carrier, 'message')
  b.carrier.send(to('a'), { text: 'hm', answering: 'x'.repeat(97) })
  t.absent('answering' in (await long), 'no name is that long')
  hangUp()
})

test('after a restart, a message still waiting says its name once delivered', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  a.carrier.send(to('b'), { text: 'at the gate' })
  await next(a.carrier, 'update')
  const { key } = await a.carrier.mine('b')
  const state = a.carrier.toJSON()
  t.alike(state.sent.b.length, 1)
  const [index] = state.sent.b[0]
  await a.carrier.close()

  const again = {
    ...a,
    carrier: new LogCarrier(a.store, b4a.alloc(32, 'a'), { name: 'p2p', state })
  }
  again.carrier.follow('b', { logs: [await b.carrier.mine('a')], devices: [b.key] })
  await again.carrier.ready()
  const delivered: Promise<Sent> = next(again.carrier, 'sent', (s) => s.state === 'delivered')
  const hangUp = await connect(again, b)
  t.is((await delivered).ref, key + ':' + index)
  hangUp()
  await again.carrier.close()
})

test('a reader from before a message named another still reads its words', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  a.carrier.send(to('b'), { text: 'yes', answering: 'c'.repeat(64) })
  const { key, encryption } = await a.carrier.mine('b')
  const core = a.store.get({
    key: b4a.from(key, 'hex'),
    encryption: { key: b4a.from(encryption, 'hex') }
  } as never)
  const block = (await core.get(0))!
  // As it was read then: what comes after is left alone.
  const state = { buffer: block, start: 0, end: block.byteLength }
  c.uint.decode(state)
  t.is(c.string.decode(state), 'yes')
  c.string.decode(state)
  t.is(c.uint.decode(state), 0, 'no logs read')
  t.is(c.string.decode(state), '', 'not data')
  t.is(c.string.decode(state), '')
  await core.close()
})

// A clock the tests move, and entries too old to keep from before `NOON`.
const NOON = 1_000_000

function clock(at = 1) {
  const now = () => now.at
  now.at = at
  return now
}

function soon() {
  return new Promise((resolve) => setTimeout(resolve, 50))
}

async function until(done: () => boolean) {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5))
}

function own(carrier: LogCarrier, id: string) {
  return carrier._conversations.get(id)!.mine as any
}

test('trimmed entries are gone from both devices, and messages still go', async (t) => {
  const now = clock()
  const a = await device(t, 'a', { now })
  const b = await device(t, 'b', { now })
  await meet(a, b)
  const hangUp = await connect(a, b)

  const got: string[] = []
  b.carrier.on('message', (m) => got.push((m as Incoming).text))
  a.carrier.send(to('b'), { text: 'old' })
  a.carrier.send(to('b'), { text: 'older than it looks' })
  await until(() => a.carrier.toJSON().answered.b === 2)
  now.at = NOON
  const kept = next(b.carrier, 'message')
  a.carrier.send(to('b'), { text: 'new' })
  await kept
  await soon()

  const mine = own(a.carrier, 'b')
  const theirs = b.carrier._conversations.get('a')!.theirs.values().next().value!.core as any
  await b.carrier.trim('a', NOON)
  await soon()
  t.absent(await theirs.has(0), 'and not asked for again')
  t.absent(await theirs.has(1))
  t.ok(await theirs.has(2), 'the new one stays')
  t.ok(await mine.has(0), 'their copy is theirs')

  await a.carrier.trim('b', NOON)
  t.absent(await mine.has(0))
  t.absent(await mine.has(1))
  t.ok(await mine.has(2))

  const after = next(b.carrier, 'message')
  const delivered = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  a.carrier.send(to('b'), { text: 'after' })
  await after
  await delivered
  t.alike(got, ['old', 'older than it looks', 'new', 'after'])
  hangUp()
})

test('what nobody has yet is never cleared, however old', async (t) => {
  const now = clock()
  const a = await device(t, 'a', { now })
  const b = await device(t, 'b', { now })
  await meet(a, b)
  a.carrier.send(to('b'), { text: 'waiting' })
  await soon()
  now.at = NOON
  await a.carrier.trim('b', NOON)

  const arrived = next(b.carrier, 'message')
  const hangUp = await connect(a, b)
  t.is((await arrived).text, 'waiting')
  hangUp()
})

test('what is not read yet is never cleared', async (t) => {
  const now = clock()
  const { a, b, cores } = fakes({ now, timeout: 20 })
  const { mineA } = await pair(a, b)
  core(cores, mineA.key).failGets = 1
  const arrived = next(b, 'message')
  a.send(fake('b'), { text: 'late' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  now.at = NOON
  await b.trim('a', NOON)
  t.is((await arrived).text, 'late')
  await Promise.all([a.close(), b.close()])
})

test('a device back where cleared entries were reads on from what is kept', async (t) => {
  const now = clock()
  const a = await device(t, 'a', { now })
  const b = await device(t, 'b', { now })
  await meet(a, b)
  const hangUp = await connect(a, b)
  a.carrier.send(to('b'), { text: 'one' })
  a.carrier.send(to('b'), { text: 'two' })
  await until(() => a.carrier.toJSON().answered.b === 2)
  hangUp()
  now.at = NOON
  await a.carrier.trim('b', NOON)
  a.carrier.send(to('b'), { text: 'three' })
  await soon()

  // The same device from before it read anything, its store new.
  const back = await device(t, 'c', { now, timeout: 100 })
  back.keyPair = b.keyPair
  back.carrier.follow('a', { logs: [await a.carrier.mine('b')], devices: [a.key] })
  const got: string[] = []
  back.carrier.on('message', (m) => got.push((m as Incoming).text))
  const arrived = next(back.carrier, 'message')
  const over = await connect(a, back)
  await arrived
  t.alike(got, ['three'], 'not stuck on what will never come')
  over()
})

test('a trim is said by the log itself, so a lost state changes nothing', async (t) => {
  const now = clock()
  const { a, b, cores } = fakes({ now })
  const { mineA, mineB } = await pair(a, b)
  a.send(fake('b'), { text: 'one' })
  await until(() => a.toJSON().answered.b === 1)
  const state = a.toJSON()
  now.at = NOON
  await a.trim('b', NOON)
  const { length } = core(cores, mineA.key)
  await a.trim('b', NOON)
  t.is(core(cores, mineA.key).length, length, 'nothing more to say')
  await a.close()

  const again = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { state, now })
  again.follow('b', { logs: [mineB], devices: ['bb'] })
  again.send(fake('b'), { text: 'two' })
  await soon()
  const block = core(cores, mineA.key).blocks.at(-1)!
  t.is(block[block.byteLength - 1], 1, 'the newest entry still says where it starts')
  await Promise.all([again.close(), b.close()])
})

test('answers alone are not worth a new entry', async (t) => {
  const now = clock()
  const { a, b, cores } = fakes({ now })
  const { mineB } = await pair(a, b)
  a.send(fake('b'), { text: 'one' })
  await until(() => a.toJSON().answered.b === 1)
  a.send(fake('b'), { text: 'two' })
  await until(() => b.toJSON().answered.a === 1)
  now.at = NOON
  const { length } = core(cores, mineB.key)
  await b.trim('a', NOON)
  t.is(core(cores, mineB.key).length, length)
  await Promise.all([a.close(), b.close()])
})

test('a log rolled back is not written to by a trim', async (t) => {
  const now = clock()
  const { a, b, cores } = fakes({ now })
  const { mineA } = await pair(a, b)
  a.send(fake('b'), { text: 'one' })
  a.send(fake('b'), { text: 'two' })
  await until(() => a.toJSON().answered.b === 2)
  core(cores, mineA.key).truncate(1)
  now.at = NOON
  await a.trim('b', NOON)
  t.is(core(cores, mineA.key).length, 1)
  await Promise.all([a.close(), b.close()])
})

test('all of a log comes at once, not one entry after another', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)
  for (let i = 0; i < 20; i++) a.carrier.send(to('b'), { text: 'line ' + i })
  await until(() => own(a.carrier, 'b').length === 20)
  const theirs = b.carrier._conversations.get('a')!.theirs.values().next().value!
  // Not read on, so only what was asked for ahead comes.
  theirs.running = true
  const hangUp = await connect(a, b)
  await until(() => theirs.core.contiguousLength === 20)
  t.pass()
  hangUp()
})

// A follower of `mine` with its own cores, given only some of its blocks.
function behind(mine: { key: string; encryption: string }, blocks: any[], opts = {}) {
  const cores = new Map<string, FakeCore>()
  const c = new LogCarrier(new FakeStore('c', cores), b4a.alloc(32, 'c'), {
    answer: 10,
    timeout: 20,
    ...opts
  })
  const log = new FakeCore(b4a.from(mine.key, 'hex'))
  log.blocks = blocks
  cores.set(mine.key, log)
  c.follow('a', { logs: [mine], devices: ['aa'] })
  const got: string[] = []
  c.on('message', (m) => got.push((m as Incoming).text))
  return { c, log, got }
}

// A log of three messages, the first two cleared by its writer.
async function cleared(now: any) {
  const { a, b, cores } = fakes({ now })
  const { mineA } = await pair(a, b)
  a.send(fake('b'), { text: 'one' })
  a.send(fake('b'), { text: 'two' })
  await until(() => a.toJSON().answered.b === 2)
  const old = core(cores, mineA.key).blocks.slice(0, 2)
  now.at = NOON
  await a.trim('b', NOON)
  a.send(fake('b'), { text: 'three' })
  await until(() => core(cores, mineA.key).length === 4)
  await Promise.all([a.close(), b.close()])
  return { mine: mineA, old, rest: core(cores, mineA.key).blocks.slice(2) }
}

function peer(from: number, to: number) {
  return { remoteContiguousLength: 0, remoteBitfield: { get: (i: number) => i >= from && i < to } }
}

test('a cleared entry is waited for while someone may have it', async (t) => {
  const { mine, old, rest } = await cleared(clock())
  const { c, log, got } = behind(mine, [null, null, ...rest])
  await soon()
  t.alike(got, [], 'nobody connected to say')
  log.peers = [peer(2, 4), peer(0, 4)]
  await soon()
  t.alike(got, [], 'one of them has it')
  log.blocks = [...old, ...rest]
  await soon()
  t.alike(got, ['one', 'two', 'three'])
  await c.close()
})

test('past a cleared entry, those already here are read', async (t) => {
  const { mine, old, rest } = await cleared(clock())
  const { c, log, got } = behind(mine, [null, old[1], ...rest])
  log.peers = [peer(2, 4)]
  let updates = 0
  c.on('update', () => updates++)
  await until(() => got.length === 2)
  t.alike(got, ['two', 'three'])
  t.ok(updates > 0, 'the app is told to save')
  await c.close()
})

test('a trim cut off before it cleared is finished by the next', async (t) => {
  const { mine, old, rest } = await cleared(clock())
  const cores = new Map<string, FakeCore>()
  const a = new LogCarrier(new FakeStore('a', cores), b4a.alloc(32, 'a'), { now: () => NOON })
  a.follow('b', { logs: [], devices: ['bb'] })
  const log = core(cores, (await a.mine('b')).key)
  t.is((await a.mine('b')).key, mine.key)
  log.blocks = [...old, ...rest]
  await a.trim('b', NOON)
  t.alike(
    log.blocks.map((b) => b !== null),
    [false, false, true, true]
  )
  await a.close()
})

test('a trim while the conversation ends or the carrier closes says nothing', async (t) => {
  const now = clock()
  const a = await device(t, 'a', { now })
  const b = await device(t, 'b', { now })
  await meet(a, b)
  const hangUp = await connect(a, b)
  a.carrier.send(to('b'), { text: 'one' })
  await until(() => a.carrier.toJSON().answered.b === 1)
  const trims = [a.carrier.trim('b', NOON), b.carrier.trim('a', NOON)]
  a.carrier.unfollow('b', { purge: true })
  b.carrier.close()
  await Promise.all(trims)
  t.pass()
  hangUp()
})

test('past a long run of cleared entries, nothing kept is missed', async (t) => {
  const now = clock()
  const a = await device(t, 'a', { now })
  const b = await device(t, 'b', { now, timeout: 100 })
  a.carrier.follow('b', { logs: [], devices: [b.key] })
  const mine = await a.carrier.mine('b')
  for (let i = 0; i < 9000; i++) a.carrier.send(to('b'), { text: 'old' })
  await until(() => own(a.carrier, 'b').length === 9000)
  // As if read by a device of theirs that's gone since.
  a.carrier._delivered('b', 9000)
  now.at = NOON
  await a.carrier.trim('b', NOON)
  a.carrier.send(to('b'), { text: 'new' })
  a.carrier.send(to('b'), { text: 'newer' })

  b.carrier.follow('a', { logs: [mine], devices: [a.key] })
  const got: string[] = []
  b.carrier.on('message', (m) => got.push((m as Incoming).text))
  const hangUp = await connect(a, b)
  await until(() => got.length === 2)
  t.alike(got, ['new', 'newer'])
  hangUp()
})

test('one who just connected gets the time to say what they have', async (t) => {
  const { mine, old, rest } = await cleared(clock())
  const { c, log, got } = behind(mine, [null, null, ...rest], { timeout: 60 })
  await new Promise((resolve) => setTimeout(resolve, 40))
  // Just before the wait ends, and before their blocks are known.
  const late = peer(0, 0)
  log.peers = [late]
  await new Promise((resolve) => setTimeout(resolve, 40))
  t.alike(got, [], 'not passed over')
  late.remoteBitfield = peer(0, 4).remoteBitfield
  log.blocks = [...old, ...rest]
  await until(() => got.length === 3)
  t.alike(got, ['one', 'two', 'three'])
  await c.close()
})
