import test from 'brittle'
import b4a from 'b4a'
import EventEmitter from 'bare-events'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import Protomux from 'protomux'
import c from 'compact-encoding'
import StreamCarrier from '../lib/stream.ts'
import type { Incoming, Sent } from '../lib/types.ts'
import { CAPS, peer } from './fake.ts'

// A hyperswarm-shaped swarm a test connects by hand.
class FakeSwarm extends EventEmitter {
  state?: string
  connections: Set<NoiseSecretStream>

  constructor(state?: string) {
    super()
    if (state !== undefined) this.state = state
    this.connections = new Set()
  }

  add(conn: NoiseSecretStream): void {
    this.connections.add(conn)
    conn.on('close', () => this.connections.delete(conn))
    this.emit('connection', conn, {})
  }
}

// Two ends of one encrypted connection, opened.
async function pair(): Promise<[NoiseSecretStream, NoiseSecretStream]> {
  const a = new NoiseSecretStream(true)
  const b = new NoiseSecretStream(false)
  a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
  await Promise.all([a.opened, b.opened])
  return [a, b]
}

function hex(conn: NoiseSecretStream): string {
  return b4a.toString(conn.publicKey, 'hex')
}

// Resolves on the next `event` from `emitter`.
function once(emitter: EventEmitter, event: string): Promise<unknown[]> {
  return new Promise((resolve) => emitter.once(event, (...args: unknown[]) => resolve(args)))
}

// Let protomux's handshakes and messages through.
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

const caps = { ...CAPS, text: 4096, replicate: true, receipts: 'delivered' as const }

async function linked(opts: { modes?: ('text' | 'replicate')[] } = {}) {
  const left = new FakeSwarm()
  const right = new FakeSwarm()
  const us = new StreamCarrier(left, { name: 'swarm', caps, ...opts })
  const them = new StreamCarrier(right, { name: 'swarm', caps, ...opts })
  const [a, b] = await pair()
  left.add(a)
  right.add(b)
  await settle()
  return { left, right, us, them, a, b, key: hex(b), ours: hex(a) }
}

test('named and capable as configured', (t) => {
  const carrier = new StreamCarrier(new FakeSwarm(), { name: 'ble', caps })

  t.is(carrier.name, 'ble')
  t.is(carrier.caps.text, 4096)
  t.is(carrier.caps.replicate, true)
})

test('modes without text carry no messages; without replicate, no connections', (t) => {
  const swarm = new FakeSwarm()

  t.is(new StreamCarrier(swarm, { name: 'x', caps, modes: ['replicate'] }).caps.text, 0)
  t.is(new StreamCarrier(swarm, { name: 'x', caps, modes: ['text'] }).caps.replicate, false)
  t.is(new StreamCarrier(swarm, { name: 'x', caps, modes: ['text'] }).caps.files, 4096)
})

test('on when the swarm has no state of its own', (t) => {
  t.is(new StreamCarrier(new FakeSwarm(), { name: 'x', caps }).state, 'on')
})

test('follows a swarm that has a state, as ble-swarm does', (t) => {
  t.plan(2)
  const swarm = new FakeSwarm('starting')
  const carrier = new StreamCarrier(swarm, { name: 'ble', caps })

  t.is(carrier.state, 'connecting')
  carrier.on('update', () => t.is(carrier.state, 'unauthorized'))
  swarm.state = 'unauthorized'
  swarm.emit('update')
})

test('ble-swarm states map onto carrier states', (t) => {
  const swarm = new FakeSwarm()
  const carrier = new StreamCarrier(swarm, { name: 'ble', caps })
  const states: Record<string, string> = {
    unsupported: 'unsupported',
    unauthorized: 'unauthorized',
    off: 'off',
    starting: 'connecting',
    waiting: 'waiting',
    on: 'on'
  }

  for (const [theirs, ours] of Object.entries(states)) {
    swarm.state = theirs
    t.is(carrier.state, ours, theirs)
  }
})

test('not live, and reaching no one, before any connection', (t) => {
  const carrier = new StreamCarrier(new FakeSwarm(), { name: 'swarm', caps })

  t.is(carrier.live(), false)
  t.alike(carrier.peers(), [])
  t.is(carrier.reaches(peer({ swarm: ['aa'] })), 'no')
})

test('a connected peer is live, reached now, and listed', async (t) => {
  const { us, key } = await linked()

  t.is(us.live(), true)
  t.is(us.reaches(peer({ swarm: [key] })), 'now')
  t.is(us.reaches(peer({ swarm: ['00'.repeat(32)] })), 'no', 'someone else')
  t.is(us.reaches(peer({ irc: ['ivanp'] })), 'no', 'no key')
  t.alike(us.peers(), [
    { carrier: 'swarm', address: key, name: null, since: 0, reach: 'now', detail: {} }
  ])
})

test('reaches them by any of their keys', async (t) => {
  const { us, key } = await linked()

  t.is(us.reaches(peer({ swarm: ['00'.repeat(32), key] })), 'now')
})

test('a connection is an update', async (t) => {
  const swarm = new FakeSwarm()
  const carrier = new StreamCarrier(swarm, { name: 'swarm', caps })
  new StreamCarrier(new FakeSwarm(), { name: 'swarm', caps })
  const [a] = await pair()

  const updated = once(carrier, 'update')
  swarm.add(a)
  await updated
  t.pass()
})

test('a message goes over, and comes in with who sent it', async (t) => {
  const { us, them, key, ours } = await linked()

  const got = once(them, 'message')
  const sent = us.send(peer({ swarm: [key] }), { text: 'on the ridge' })
  const [msg] = (await got) as [Incoming]

  t.is(sent.via, 'swarm')
  t.is(sent.address, key)
  t.ok(sent.id > 0)
  t.alike(msg, {
    via: 'swarm',
    from: ours,
    text: 'on the ridge',
    proof: { kind: 'key', key: ours }
  })
})

test('an action goes over as an action', async (t) => {
  const { us, them, key, ours } = await linked()

  const got = once(them, 'message')
  us.send(peer({ swarm: [key] }), { text: '* dom waves', action: 'waves' })
  const [msg] = (await got) as [Incoming]

  t.alike(msg, {
    via: 'swarm',
    from: ours,
    text: '* dom waves',
    proof: { kind: 'key', key: ours },
    action: 'waves'
  })
})

test('a message is sending until they say they have it, then delivered', async (t) => {
  const { us, key } = await linked()

  const updated = once(us, 'sent')
  const sent = us.send(peer({ swarm: [key] }), { text: 'hi' })
  t.is(sent.state, 'sending')

  const [update] = (await updated) as [Sent]
  t.is(update, sent)
  t.is(sent.state, 'delivered')
})

test('text over unicode keeps every character', async (t) => {
  const { us, them, key } = await linked()

  const got = once(them, 'message')
  us.send(peer({ swarm: [key] }), { text: 'здравей 👋' })
  const [msg] = (await got) as [Incoming]

  t.is(msg.text, 'здравей 👋')
})

test('fails at once to someone not connected', (t) => {
  const carrier = new StreamCarrier(new FakeSwarm(), { name: 'swarm', caps })

  const sent = carrier.send(peer({ swarm: ['00'.repeat(32)] }), { text: 'hi' })
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NOT_CONNECTED')
  t.is(sent.address, null)
})

test('a closed connection drops the peer, and fails what is still sending', async (t) => {
  const { us, a, key } = await linked()

  // Sent, then closed before their answer can come back.
  const sent = us.send(peer({ swarm: [key] }), { text: 'hi' })
  const failed = once(us, 'sent')
  a.destroy()
  await failed
  await settle()

  t.is(sent.state, 'failed')
  t.is(sent.reason, 'CLOSED')
  t.alike(us.peers(), [])
  t.is(us.live(), false)
  t.is(us.reaches(peer({ swarm: [key] })), 'no')
})

test('connections are handed out for replication, with where from', async (t) => {
  const swarm = new FakeSwarm()
  const carrier = new StreamCarrier(swarm, { name: 'ble', caps })
  const [a] = await pair()

  const handed = once(carrier, 'connection')
  swarm.add(a)
  const [conn, info] = await handed

  t.is(conn, a)
  t.alike(info, { via: 'ble', caps: carrier.caps })
})

test('without replicate, no connection is handed out', async (t) => {
  const swarm = new FakeSwarm()
  const carrier = new StreamCarrier(swarm, { name: 'ble', caps, modes: ['text'] })
  carrier.on('connection', () => t.fail())
  const [a] = await pair()

  swarm.add(a)
  await settle()
  t.pass()
})

test('without text, a connection is still listed, but not for messages', async (t) => {
  const { us, key } = await linked({ modes: ['replicate'] })

  t.is(us.peers().length, 1)
  t.is(us.caps.text, 0)
})

test('messages and the app’s own use of the connection share it', async (t) => {
  const left = new FakeSwarm()
  const right = new FakeSwarm()
  const us = new StreamCarrier(left, { name: 'swarm', caps })
  const them = new StreamCarrier(right, { name: 'swarm', caps })

  // The app opens its own channel on every connection, as replication does.
  const theirs: string[] = []
  for (const [carrier, into] of [
    [us, null],
    [them, theirs]
  ] as const) {
    carrier.on('connection', (conn) => {
      const channel = Protomux.from(conn as NoiseSecretStream).createChannel({
        protocol: 'test/app'
      })
      const message = channel!.addMessage({
        encoding: c.string,
        onmessage: (text: string) => into?.push(text)
      })
      channel!.open()
      setTimeout(() => message.send('app data'), 10)
    })
  }

  const [a, b] = await pair()
  left.add(a)
  right.add(b)
  await settle()

  const got = once(them, 'message')
  us.send(peer({ swarm: [hex(b)] }), { text: 'and a message' })
  const [msg] = (await got) as [Incoming]
  await settle()

  t.is(msg.text, 'and a message')
  t.alike(theirs, ['app data'])
})

test('a peer reconnecting is one peer, on the newest connection', async (t) => {
  const left = new FakeSwarm()
  const right = new FakeSwarm()
  const us = new StreamCarrier(left, { name: 'swarm', caps })
  const them = new StreamCarrier(right, { name: 'swarm', caps })
  const keyPair = NoiseSecretStream.keyPair()

  const first = new NoiseSecretStream(true)
  const theirFirst = new NoiseSecretStream(false, null, { keyPair })
  first.rawStream.pipe(theirFirst.rawStream).pipe(first.rawStream)
  await Promise.all([first.opened, theirFirst.opened])
  left.add(first)
  right.add(theirFirst)
  await settle()

  const second = new NoiseSecretStream(true)
  const theirSecond = new NoiseSecretStream(false, null, { keyPair })
  second.rawStream.pipe(theirSecond.rawStream).pipe(second.rawStream)
  await Promise.all([second.opened, theirSecond.opened])
  left.add(second)
  right.add(theirSecond)
  await settle()

  first.destroy()
  await settle()

  const key = b4a.toString(keyPair.publicKey, 'hex')
  t.is(us.peers().length, 1)
  t.is(us.reaches(peer({ swarm: [key] })), 'now', 'still reached on the second')

  const got = once(them, 'message')
  us.send(peer({ swarm: [key] }), { text: 'still here' })
  const [msg] = (await got) as [Incoming]
  t.is(msg.text, 'still here')
})

// Our carrier on one end; on the other, a peer speaking the message channel
// by hand, so a test can send it anything and choose whether to answer.
async function rogue(opts: { timeout?: number } = {}) {
  const swarm = new FakeSwarm()
  const us = new StreamCarrier(swarm, { name: 'swarm', caps, ...opts })
  const [a, b] = await pair()
  b.on('error', () => {})
  swarm.add(a)

  const received: Uint8Array[] = []
  const channel = Protomux.from(b).createChannel({ protocol: 'anypath/text' })!
  const text = channel.addMessage({
    encoding: c.raw,
    onmessage: (bytes: Uint8Array) => received.push(bytes)
  })
  const answer = channel.addMessage({ encoding: c.uint })
  channel.open()
  await settle()

  return { us, a, b, text, answer, received, key: hex(b) }
}

// A message as it goes over the wire.
function frame(id: number, text: string, action = ''): Uint8Array {
  return b4a.concat([c.encode(c.uint, id), c.encode(c.string, text), c.encode(c.string, action)])
}

function closed(conn: NoiseSecretStream): Promise<void> {
  return new Promise((resolve) => conn.once('close', () => resolve()))
}

test('a message as long as the carrier carries goes over', async (t) => {
  const { us, them, key } = await linked()

  const got = once(them, 'message')
  us.send(peer({ swarm: [key] }), { text: 'x'.repeat(4096) })
  const [msg] = (await got) as [Incoming]

  t.is(msg.text.length, 4096)
})

test('a message longer than the carrier carries fails at once, and nothing goes', async (t) => {
  const { us, received, key } = await rogue()

  // 4098 bytes: the limit is in bytes, not characters.
  const sent = us.send(peer({ swarm: [key] }), { text: 'я'.repeat(2049) })
  await settle()

  t.is(sent.state, 'failed')
  t.is(sent.reason, 'TOO_LONG')
  t.is(received.length, 0)
})

test('a message too big to carry closes that connection unread', async (t) => {
  const { us, a, text } = await rogue()
  us.on('message', () => t.fail('nothing comes in'))

  const gone = closed(a)
  text.send(frame(1, 'x'.repeat(5000)))
  await gone
  await settle()

  t.alike(us.peers(), [], 'the peer is dropped')
})

test('a message that does not decode closes that connection, and nothing throws', async (t) => {
  const { us, a, text } = await rogue()
  us.on('message', () => t.fail('nothing comes in'))

  const gone = closed(a)
  // A length that runs past the end of the frame.
  text.send(b4a.from([0x01, 0x7f, 0x61]))
  await gone
  await settle()

  t.alike(us.peers(), [])
})

test('a carrier with a bad peer still talks to the others', async (t) => {
  const left = new FakeSwarm()
  const right = new FakeSwarm()
  const us = new StreamCarrier(left, { name: 'swarm', caps })
  const them = new StreamCarrier(right, { name: 'swarm', caps })

  const [bad, rogueEnd] = await pair()
  rogueEnd.on('error', () => {})
  left.add(bad)
  const channel = Protomux.from(rogueEnd).createChannel({ protocol: 'anypath/text' })!
  const text = channel.addMessage({ encoding: c.raw })
  channel.open()
  await settle()
  text.send(b4a.from([0xff]))
  await closed(bad)

  const [a, b] = await pair()
  left.add(a)
  right.add(b)
  await settle()

  const got = once(them, 'message')
  us.send(peer({ swarm: [hex(b)] }), { text: 'still fine' })
  const [msg] = (await got) as [Incoming]
  t.is(msg.text, 'still fine')
})

test('a message nobody answers fails once the timeout passes', async (t) => {
  const { us, received, key } = await rogue({ timeout: 50 })

  const updated = once(us, 'sent')
  const sent = us.send(peer({ swarm: [key] }), { text: 'anyone?' })
  await updated

  t.is(received.length, 1, 'it went over')
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'TIMEOUT')
})

test('an answer after the timeout changes nothing', async (t) => {
  const { us, answer, key } = await rogue({ timeout: 50 })

  const updates: Sent[] = []
  us.on('sent', (s) => updates.push(s as Sent))
  const sent = us.send(peer({ swarm: [key] }), { text: 'late' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  answer.send(sent.id)
  await settle()

  t.is(sent.state, 'failed')
  t.is(updates.length, 1)
})

test('a message failed by a closed connection does not time out as well', async (t) => {
  const { us, a, key } = await rogue({ timeout: 50 })

  const updates: Sent[] = []
  us.on('sent', (s) => updates.push(s as Sent))
  const sent = us.send(peer({ swarm: [key] }), { text: 'hi' })
  a.destroy()
  await new Promise((resolve) => setTimeout(resolve, 100))

  t.is(sent.reason, 'CLOSED')
  t.is(updates.length, 1)
})

test('a fault in a connection only replicated over is a warning, and costs that connection', async (t) => {
  const swarm = new FakeSwarm()
  const carrier = new StreamCarrier(swarm, { name: 'swarm', caps, modes: ['replicate'] })
  const [a, b] = await pair()
  swarm.add(a)
  const fault = new TypeError('not what was expected')
  const open = (conn: NoiseSecretStream, onmessage: () => void) => {
    const channel = Protomux.from(conn).createChannel({ protocol: 'app' })
    const message = channel.addMessage({ encoding: c.raw, onmessage })
    channel.open()
    return { channel, message }
  }
  // As the app would, on the connection it's handed.
  const ours = open(a, () => {
    throw fault
  })
  const theirs = open(b, () => {})
  await Promise.all([ours.channel.fullyOpened(), theirs.channel.fullyOpened()])

  const closed = new Promise((resolve) => a.on('close', resolve))
  const warned = once(carrier, 'warning')
  theirs.message.send(b4a.from('hi'))
  const [err] = (await warned) as [Error]
  t.is(err.cause, fault)
  await closed
  t.absent(carrier.live())
})
