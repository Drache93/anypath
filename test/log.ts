import test from 'brittle'
import b4a from 'b4a'
import Corestore from 'corestore'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import LogCarrier from '../lib/log.ts'
import type { Incoming, Sent } from '../lib/types.ts'

// One device: its own store, secret and key pair, and a log carrier.
async function device(t: any, name: string) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const keyPair = NoiseSecretStream.keyPair()
  const carrier = new LogCarrier(store, b4a.alloc(32, name), { name: 'p2p' })
  return { store, keyPair, carrier, key: b4a.toString(keyPair.publicKey, 'hex') }
}

type Device = Awaited<ReturnType<typeof device>>

// Two devices in range: one encrypted connection, handed to both carriers.
async function connect(a: Device, b: Device) {
  const x = new NoiseSecretStream(true, null, { keyPair: a.keyPair })
  const y = new NoiseSecretStream(false, null, { keyPair: b.keyPair })
  for (const s of [x, y, x.rawStream, y.rawStream]) s.on('error', () => {})
  x.rawStream.pipe(y.rawStream).pipe(x.rawStream)
  await Promise.all([x.opened, y.opened])
  a.carrier.add(x as never)
  b.carrier.add(y as never)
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
  t.is((await delivered).id, sent.id)
  hangUp()
})

test('written while apart, it goes once the phones are close', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  await meet(a, b)

  t.is(a.carrier.reaches(to('b')), 'maybe', 'not in range, but it will go')
  a.carrier.send(to('b'), { text: 'see you at the gate' })
  a.carrier.send(to('b'), { text: 'row 12', action: 'sits in' })
  await new Promise((resolve) => setTimeout(resolve, 50))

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

test('relayed by your own laptop, delivered once their answer comes back through it', async (t) => {
  const phone = await device(t, 'phone')
  const laptop = await device(t, 'laptop')
  const friend = await device(t, 'friend')
  for (const d of [phone, laptop, friend]) d.carrier.follow('chat', { logs: [], devices: [] })
  const [p, l, f] = await Promise.all([phone, laptop, friend].map((d) => d.carrier.mine('chat')))
  // Your laptop is yours, not theirs: it carries, but having it isn't
  // delivered.
  phone.carrier.follow('chat', { logs: [l, f], devices: [friend.key] })
  laptop.carrier.follow('chat', { logs: [p, f], devices: [friend.key] })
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

  const positions = b.carrier.positions()
  t.is(Object.values(positions)[0], 1)

  const again = new LogCarrier(b.store, b4a.alloc(32, 'b'), { name: 'p2p', positions })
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
