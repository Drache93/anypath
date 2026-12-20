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
  a.carrier.follow('b', { log: null, devices: [b.key] })
  b.carrier.follow('a', { log: null, devices: [a.key] })
  const [mineA, mineB] = await Promise.all([a.carrier.mine('b'), b.carrier.mine('a')])
  // Only now are both logs known: each follows the other's.
  a.carrier.follow('b', { log: mineB, devices: [b.key] })
  b.carrier.follow('a', { log: mineA, devices: [a.key] })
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

test('a device in between carries it on, unread: relayed, then delivered', async (t) => {
  const a = await device(t, 'a')
  const b = await device(t, 'b')
  const carrier = await device(t, 'c')
  await meet(a, b)
  const [mineA, mineB] = await Promise.all([a.carrier.mine('b'), b.carrier.mine('a')])
  // Only the logs' keys, not what they're encrypted with.
  carrier.carrier.carry(mineA.key)
  carrier.carrier.carry(mineB.key)

  const offA = await connect(a, carrier)
  const offB = await connect(carrier, b)

  const relayed: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'relayed')
  const arrived: Promise<Incoming> = next(b.carrier, 'message')
  const delivered: Promise<Sent> = next(a.carrier, 'sent', (s) => s.state === 'delivered')
  const sent = a.carrier.send(to('b'), { text: 'landed' })
  await relayed
  t.is((await arrived).text, 'landed', 'reached them, though the two never connected')
  await delivered
  t.is(sent.state, 'delivered', 'their answer came back the same way')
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
  again.follow('a', { log: mineA, devices: [a.key] })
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
  carrier.follow('b', { log: null, devices: [] })
  await store.close()
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.pass('nothing thrown')
})
