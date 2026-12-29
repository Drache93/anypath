import EventEmitter from 'bare-events'
import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import { idOf } from '../lib/bitchat/keys.ts'
import { NEARBY } from '../lib/bitchat.ts'
import { fragment } from '../lib/bitchat/fragments.ts'
import {
  ANNOUNCE,
  ENCRYPTED,
  HANDSHAKE,
  MESSAGE,
  SYNC,
  decode,
  encode,
  packet
} from '../lib/bitchat/packet.ts'
import { Air, link, stranger } from './bitchat/air.ts'
import type { Phone } from './bitchat/air.ts'

// What Bitchat's own apps do that ours wouldn't between themselves, and what
// someone close by might try.

const near = { channel: true, addresses: { bitchat: [NEARBY] } }
const to = (phone: Phone) => ({ channel: false, addresses: { bitchat: [phone.carrier.address] } })
const texts = (phone: Phone) => phone.messages.map((m) => m.text)
const id = (phone: Phone) => idOf(b4a.from(phone.carrier.address, 'hex'))

test('Android writes to everyone with an address for that, and signs it', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const eve = stranger(air, a)
  await eve.say(eve.hello())
  const [end] = await air.meet(a, b)
  await air.wait(20)
  const p = { ...packet(MESSAGE, eve.id, b4a.from('hi'), { at: air.clock.now() }), all: true }
  await eve.say(eve.sign(p))
  t.alike(texts(a), ['hi'])
  t.alike(texts(b), ['hi'], 'passed on as it was signed')
  const passed = end.sent.map((bytes) => decode(bytes)!).find((p) => p.type === MESSAGE)!
  t.is(passed.all, true)
})

test('an iPhone sends what we missed in pieces to us', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const eve = stranger(air, a)
  await eve.say(eve.hello())
  await air.wait(4)
  t.ok(eve.got().some((p) => p.type === SYNC))
  const at = air.clock.now() - 600000
  const missed = eve.sign(packet(MESSAGE, eve.id, b4a.alloc(1000, 97), { at }))
  const pieces = fragment({ ...missed, ttl: 0, answer: true }, 500, b4a.alloc(8, 1))
  for (const piece of pieces) await eve.end.send(encode({ ...piece, to: id(a) }))
  await air.settle()
  t.alike(texts(a), ['a'.repeat(1000)])
  t.is(a.messages[0].old, true)
})

test('a long message someone missed reaches them too', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  a.carrier.send(near, { text: 'x'.repeat(2000) })
  await air.settle()
  await air.wait(300)
  const c = air.phone(3, 'vera')
  await air.meet(b, c)
  await air.wait(20)
  t.alike(texts(c), ['x'.repeat(2000)])
})

test('someone beginning sessions in every name does not stop a private message', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const eve = stranger(air, b)
  let n = 0
  const flood = async () => {
    for (let i = 0; i < 30; i++) {
      const from = i % 2 === 0 ? id(a) : b4a.toString(b4a.alloc(8, ++n), 'hex')
      const payload = b4a.alloc(32, i + 1)
      const p = packet(HANDSHAKE, from, payload, { to: id(b), at: air.clock.now() + i })
      await eve.end.send(encode(p))
    }
  }
  for (let i = 0; i < 5; i++) {
    await flood()
    await air.wait(1)
  }
  const sent = a.carrier.send(to(b), { text: 'through' })
  for (let i = 0; i < 12; i++) {
    await flood()
    await air.wait(1)
  }
  t.is(sent.state, 'delivered')
})

test('a file in the session before is sent again in the next, and shown once', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  a.carrier.send(to(b), { text: 'hello' })
  await air.settle()
  end.close()
  air.phones.pop()

  // Restarted: it has none of our sessions, and never said goodbye.
  const again = air.phone(2, 'boris')
  await air.meet(a, again)
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(2000, 3) }
  const sent = a.carrier.send(to(again), { text: '', file })
  await air.wait(5)
  t.is(sent.state, 'delivered')
  t.is(again.messages.length, 1)
})

test('leaving ends the session, so the next message begins another', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  a.carrier.send(to(b), { text: 'one' })
  await air.settle()
  b.carrier.stop()
  await air.settle()
  t.absent(a.carrier._sessions.ready(id(b)))
  b.carrier.start()
  await air.wait(5)
  const sent = a.carrier.send(to(b), { text: 'two' })
  await air.wait(2)
  t.is(sent.state, 'delivered')
})

test('something that will not open does not end a session that works', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  a.carrier.send(to(b), { text: 'one' })
  await air.settle()
  const session = b.carrier._sessions.current(id(a))
  const eve = stranger(air, b)
  const p = packet(ENCRYPTED, id(a), b4a.alloc(64, 9), { to: id(b), at: air.clock.now() })
  await eve.say(p)
  t.is(b.carrier._sessions.current(id(a)), session)
})

test('one with many names does not silence the others', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const eve = stranger(air, b)
  await eve.say(eve.hello())
  for (let i = 0; i < 400; i++) {
    // Dated back, a minute each.
    const at = air.clock.now() - (i % 60) * 60000 - i
    await eve.end.send(encode(eve.sign(packet(MESSAGE, eve.id, b4a.from('s' + i), { at }))))
    if (i % 100 === 99) await air.wait(5)
  }
  await air.settle()
  t.ok(b.messages.length < 260)
  a.carrier.send(near, { text: 'still here' })
  await air.settle()
  t.is(b.messages.at(-1)!.text, 'still here')
})

test('someone who announced themselves with another person’s key gives way to them', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const eve = stranger(air, b)
  await eve.say(eve.hello({ as: a, name: 'not ana', at: air.clock.now() + 9 * 60000 }))
  b.carrier.keep([a.carrier.address])
  await air.meet(a, b)
  await air.wait(30)
  const seen = b.carrier.peers().find((p) => p.address === a.carrier.address)!
  t.is(seen.name, 'ana')
  t.is(seen.reach, 'now')
  a.carrier.send(near, { text: 'me' })
  await air.settle()
  t.is(b.messages[0].proof!.key, a.carrier.address)
})

test('an announcement played back does not swallow a file', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const eve = stranger(air, b)
  const ends = link()
  a.carrier.add(ends[0])
  const said: Uint8Array[] = []
  ends[1].on('data', (bytes: any) => said.push(bytes))
  await air.settle()
  await eve.end.send(said[0])
  await air.settle()
  await air.meet(a, b)
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(3000, 3) }
  const sent = b.carrier.send(to(a), { text: '', file })
  await air.wait(3)
  t.is(sent.state, 'delivered')
})

test('a private message heard twice is still passed on', async (t) => {
  const air = new Air()
  const b = air.phone(2, 'boris')
  const one = stranger(air, b)
  const two = stranger(air, b)
  const c = air.phone(3, 'vera')
  const [end] = await air.meet(b, c)
  const words = packet(ENCRYPTED, one.id, b4a.alloc(40), { to: id(c), at: air.clock.now() })
  one.end.send(encode(words))
  two.end.send(encode(words))
  await air.settle()
  t.is(end.sent.map((bytes) => decode(bytes)!).filter((p) => p.type === ENCRYPTED).length, 1)
})

test('several files at once are each timed from when they went', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const data = b4a.alloc(50000, 1)
  const file = { name: 'x', type: 'image/jpeg', data }
  const all = [1, 2, 3].map(() => a.carrier.send(to(b), { text: '', file }))
  await air.wait(100)
  await air.settle(500)
  t.alike(
    all.map((s) => s.state),
    ['delivered', 'delivered', 'delivered']
  )
})

test('a link that hangs does not hold up the others', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const [stuck] = link()
  stuck.send = () => new Promise(() => {})
  a.carrier.add(stuck)
  const sent = a.carrier.send(near, { text: 'hi' })
  await air.settle()
  t.is(sent.state, 'sent')
})

test('strangers’ private messages are only so many a minute', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  for (let i = 0; i < 150; i++) a.carrier.send(to(b), { text: 'n' + i })
  await air.settle(200)
  t.is(b.messages.length, 120)
})

test('several long private messages at once all arrive', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const all = [1, 2, 3].map((i) => a.carrier.send(to(b), { text: (i + 'word ').repeat(650) }))
  await air.settle(300)
  await air.wait(5)
  t.alike(
    all.map((s) => s.state),
    ['delivered', 'delivered', 'delivered']
  )
})

test('a file finds someone who moved to another phone’s side', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const x = air.phone(3, 'x')
  const y = air.phone(4, 'y')
  await air.meet(b, x)
  await air.meet(b, y)
  const [end] = await air.meet(a, x)
  await air.wait(25)
  a.carrier.send(to(b), { text: 'hello' })
  await air.wait(5)
  end.close()
  await air.meet(a, y)
  await air.wait(25)
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(3000, 1) }
  const sent = b.carrier.send(to(a), { text: '', file })
  await air.settle(200)
  await air.wait(5)
  t.is(sent.state, 'delivered')
})

test('what will not open cannot keep a file from arriving', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  a.carrier.send(to(b), { text: 'x' })
  await air.settle()
  const eve = stranger(air, a)

  // Twenty pieces a second.
  const held: (() => void)[] = []
  const send = end.send.bind(end)
  end.send = (bytes) => {
    if (bytes.byteLength < 400) return send(bytes)
    return new Promise<void>((resolve) => held.push(() => resolve(send(bytes))))
  }
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(100000, 1) }
  const sent = a.carrier.send(to(b), { text: '', file })
  let made = 0
  let session = a.carrier._sessions.current(id(b))
  for (let i = 0; i < 45; i++) {
    const at = air.clock.now()
    await eve.end.send(encode(packet(ENCRYPTED, id(b), b4a.alloc(64, i), { to: id(a), at })))
    for (let n = 0; n < 20; n++) {
      for (let w = 0; w < 5 && held.length === 0; w++) await air.settle(1)
      held.shift()?.()
    }
    air.clock.tick(1000)
    for (const { carrier } of air.phones) carrier.tick()
    if (a.carrier._sessions.current(id(b)) !== session) made++
    session = a.carrier._sessions.current(id(b))
  }
  t.ok(made <= 2)
  t.is(sent.state, 'delivered')
  t.is(b.messages.filter((m) => m.file !== undefined).length, 1)
})

test('a file on a link that hangs fails in the end', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  a.carrier.send(to(b), { text: 'x' })
  await air.settle()
  end.send = () => new Promise(() => {})
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(3000, 1) }
  const sent = a.carrier.send(to(b), { text: '', file })
  await air.wait(11 * 60)
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NOT_SENT')
})

test('phones behind one shared link hear each other through us', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const c = air.phone(3, 'vera')
  const [toA, fromA] = link()
  const [toC, fromC] = link()
  // Ours: what either writes comes out of it, and both get what it sends.
  const all: any = new EventEmitter()
  all.max = 509
  all.shared = true
  all.send = async (bytes: Uint8Array) => {
    await Promise.all([toA.send(bytes), toC.send(bytes)])
  }
  toA.on('data', (bytes: any) => all.emit('data', bytes))
  toC.on('data', (bytes: any) => all.emit('data', bytes))
  a.carrier.add(fromA)
  b.carrier.add(all)
  await air.settle()
  c.carrier.add(fromC)
  all.emit('joined')
  await air.wait(5)

  a.carrier.send(near, { text: 'all of you' })
  await air.settle()
  t.is(b.messages.length, 1)
  t.is(c.messages[0].text, 'all of you')
  t.is(a.messages.length, 0)
  t.is(b.carrier.whose(all), null)
  t.is(a.carrier.whose(fromA), b.carrier.address)

  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(3000, 1) }
  const sent = a.carrier.send(to(c), { text: '', file })
  await air.settle(200)
  await air.wait(5)
  t.is(sent.state, 'delivered')
  t.is(c.messages.at(-1)!.file!.data.byteLength, 3000)
})

test('a file is passed on to someone behind a shared link, whoever else says they are them', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const c = air.phone(3, 'vera')
  const [ours, theirs] = link()
  const all: any = new EventEmitter()
  all.max = 509
  all.shared = true
  all.send = (bytes: Uint8Array) => ours.send(bytes)
  const said: Uint8Array[] = []
  ours.on('data', (bytes: any) => {
    said.push(bytes)
    all.emit('data', bytes)
  })
  b.carrier.add(all)
  c.carrier.add(theirs)
  await air.settle()
  const eve = stranger(air, b)
  await eve.end.send(said.find((bytes) => decode(bytes)!.type === ANNOUNCE)!)
  await air.meet(a, b)
  await air.wait(25)
  const file = { name: 'x', type: 'image/jpeg', data: b4a.alloc(3000, 1) }
  const sent = a.carrier.send(to(c), { text: '', file })
  await air.settle(200)
  await air.wait(5)
  t.is(sent.state, 'delivered')
})
