import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import * as nip19 from 'nostr-tools/nip19'
import * as pure from 'nostr-tools/pure'
import AnyPath from '../index.ts'
import { NEARBY, meshId } from '../lib/bitchat.ts'
import { idOf, keys, sign } from '../lib/bitchat/keys.ts'
import { ENCRYPTED, LEAVE, MESSAGE, decode, encode, packet } from '../lib/bitchat/packet.ts'
import { encodeState } from '../lib/bitchat/payloads.ts'
import { Air, stranger } from './bitchat/air.ts'
import type { Phone } from './bitchat/air.ts'
import FakeCarrier from './fake.ts'

const near = { channel: true, addresses: { bitchat: [NEARBY] } }
const to = (phone: Phone) => ({ channel: false, addresses: { bitchat: [phone.carrier.address] } })
const texts = (phone: Phone) => phone.messages.map((m) => m.text)

test('off, then looking, then on; whoever is linked is around, with their name', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  t.is(a.carrier.state, 'connecting')
  t.alike(a.carrier.peers(), [])
  const [end] = await air.meet(a, b)
  t.is(a.carrier.state, 'on')
  const [seen] = a.carrier.peers()
  t.is(seen.name, 'boris')
  t.is(seen.address, b.carrier.address)
  t.is(seen.reach, 'now')
  t.alike(seen.detail, { linked: true, files: true })
  t.is(a.carrier.reaches(to(b)), 'now')
  t.is(a.carrier.reaches(near), 'now')

  end.close()
  t.is(a.carrier.state, 'connecting')
  t.is(a.carrier.reaches(to(b)), 'no')
  a.carrier.stop()
  t.is(a.carrier.state, 'off')
})

test('someone not heard for a while, or who left, is not around', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  await air.wait(100)
  t.is(a.carrier.reaches(to(b)), 'now', 'they go on saying so')
  b.carrier.stop()
  await air.settle()
  t.is(a.carrier.reaches(to(b)), 'no')
  t.is(a.carrier.send(to(b), { text: 'hi' }).reason, 'NOT_NEAR')
})

test('said to everyone near', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const sent = a.carrier.send(near, { text: 'anyone here?' })
  t.is(sent.state, 'sending')
  await air.settle()
  t.is(sent.state, 'sent')
  t.is(b.messages.length, 1)
  const [m] = b.messages
  t.is(m.text, 'anyone here?')
  t.is(m.from, a.carrier.address)
  t.is(m.name, 'ana')
  t.is(m.to, NEARBY)
  t.is(m.id, sent.ref)
  t.absent(m.direct)
  t.absent(m.old)
  t.absent(m.proof, 'nothing has shown the key they sign with is theirs yet')
  t.is(a.messages.length, 0)

  a.carrier.send(near, { text: '', action: 'waves' })
  await air.settle()
  t.is(b.messages[1].action, 'waves')
})

test('passed on, once, to phones out of reach, and private words too', async (t) => {
  const air = new Air()
  const all = [1, 2, 3, 4].map((n) => air.phone(n, 'p' + n))
  for (let i = 0; i < 3; i++) await air.meet(all[i], all[i + 1])
  // A ring, so everything comes two ways.
  await air.meet(all[3], all[0])
  await air.wait(20)
  all[0].carrier.send(near, { text: 'round we go' })
  await air.settle()
  for (const phone of all.slice(1)) t.alike(texts(phone), ['round we go'])

  t.is(all[0].carrier.reaches(to(all[2])), 'now')
  const sent = all[0].carrier.send(to(all[2]), { text: 'only you' })
  await air.settle()
  t.is(sent.state, 'delivered')
  t.alike(texts(all[2]), ['round we go', 'only you'])
  t.is(all[1].messages.length + all[3].messages.length, 2)
})

test('a private message says it arrived, and is proven', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  const sent = a.carrier.send(to(b), { text: 'secret plans' })
  t.is(sent.state, 'sending')
  await air.settle()
  t.is(sent.state, 'delivered')
  const [m] = b.messages
  t.is(m.text, 'secret plans')
  t.is(m.direct, true)
  t.is(m.to, b.carrier.address)
  t.is(m.id, sent.ref)
  t.alike(m.proof, { kind: 'key', key: a.carrier.address })
  for (const bytes of end.sent) t.absent(b4a.toString(bytes).includes('secret plans'))

  b.carrier.send(to(a), { text: 'back' })
  a.carrier.send(near, { text: 'to all' })
  await air.settle()
  t.is(a.messages[0].text, 'back')
  t.alike(b.messages[1].proof, m.proof, 'now what they say to everyone is known to be theirs')
})

test('both write first at the same moment', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const one = a.carrier.send(to(b), { text: 'one' })
  const two = b.carrier.send(to(a), { text: 'two' })
  await air.wait(12)
  t.is(one.state, 'delivered')
  t.is(two.state, 'delivered')
  t.alike([texts(a), texts(b)], [['two'], ['one']])
})

test('a long private message goes in parts and has arrived when all have', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const text = 'дума '.repeat(150).trim()
  const sent = a.carrier.send(to(b), { text })
  await air.settle()
  t.is(sent.state, 'delivered')
  t.ok(b.messages.length > 3)
  t.is(texts(b).join(' '), text)
  t.is(a.carrier.send(to(b), { text: 'x'.repeat(4001) }).reason, 'TOO_LONG')
})

test('lost on the way: sent again, and shown once', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [ours, theirs] = await air.meet(a, b)
  a.carrier.send(to(b), { text: 'hello' })
  await air.settle()

  // Their word that it arrived is lost.
  theirs.lose = (bytes) => decode(bytes)?.type === ENCRYPTED
  const sent = a.carrier.send(to(b), { text: 'again?' })
  await air.settle()
  t.is(sent.state, 'sending')
  theirs.lose = () => false
  await air.wait(12)
  t.is(sent.state, 'delivered')
  t.alike(texts(b), ['hello', 'again?'])

  ours.lose = (bytes) => decode(bytes)?.type === ENCRYPTED
  const never = a.carrier.send(to(b), { text: 'never' })
  await air.wait(62)
  t.is(never.state, 'failed')
  t.is(never.reason, 'NO_ANSWER')
})

test('one of them restarts: the next message still gets there', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  a.carrier.send(to(b), { text: 'before' })
  await air.settle()

  end.close()
  air.phones.pop()
  const again = air.phone(2, 'boris')
  await air.meet(a, again)
  const sent = a.carrier.send(to(again), { text: 'after' })
  await air.wait(3)
  t.is(sent.state, 'delivered')
  t.alike(texts(again), ['after'])
})

test('what was said while they were away comes when they are back, once', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  a.carrier.send(near, { text: 'first' })
  await air.settle()
  await air.wait(600)

  const c = air.phone(3, 'vera')
  const [end] = await air.meet(b, c)
  await air.wait(20)
  t.alike(texts(c), ['first'])
  t.is(c.messages[0].old, true)
  t.ok(c.messages[0].written! < air.clock.now() - 500000)
  t.is(c.messages[0].name, 'ana')

  // The same again after a restart, from what was saved.
  const state = JSON.parse(JSON.stringify(c.carrier.toJSON()))
  end.close()
  air.phones.pop()
  const again = air.phone(3, 'vera', { state })
  await air.meet(b, again)
  await air.wait(20)
  t.alike(texts(again), [])
})

test('photos and files: to everyone, and to one person who has said they open them', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const data = b4a.alloc(60000, 7)
  const sent = a.carrier.send(near, { text: '', file: { name: 'x', type: 'image/jpeg', data } })
  await air.settle(400)
  t.is(sent.state, 'sent')
  t.alike(b.messages[0].file!.data, data)
  t.is(b.messages[0].file!.type, 'image/jpeg')
  t.ok(/^img_.*\.jpg$/.test(b.messages[0].file!.name))

  const photo = a.carrier.send(to(b), { text: '', file: { name: 'x', type: 'image/jpeg', data } })
  await air.settle(400)
  t.is(photo.state, 'delivered')
  t.alike(b.messages[1].file!.data, data)
  t.is(b.messages[1].direct, true)

  const pdf = { name: 'notes.pdf', type: 'application/pdf', data: b4a.alloc(10, 1) }
  const other = a.carrier.send(to(b), { text: '', file: pdf })
  await air.settle(400)
  t.is(other.state, 'sent', 'Bitchat never says those arrived')
  t.alike(b.messages[2].file, pdf)

  const long = { ...pdf, data: b4a.alloc(a.carrier.caps.attached! + 1) }
  t.is(a.carrier.send(near, { text: '', file: long }).reason, 'TOO_LONG')
  const most = { ...pdf, data: b4a.alloc(a.carrier.caps.attached!) }
  t.is(a.carrier.send(near, { text: '', file: most }).reason, null)
})

test('turned off, what was still on its way has failed', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  // It hears nothing back.
  b.carrier.stop()
  const sent = a.carrier.send(to(b), { text: 'there?' })
  t.is(sent.state, 'sending')
  a.carrier.stop()
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'BITCHAT_OFFLINE')
})

test('no file goes to an app that has not said it opens them', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  // As an app from before that says of itself.
  b.carrier._state = () => encodeState(0, b.carrier._keys.sign.publicKey)
  await air.meet(a, b)
  const file = { name: 'a.txt', type: 'text/plain', data: b4a.from('hi') }
  const sent = a.carrier.send(to(b), { text: '', file })
  await air.settle()
  t.is(sent.state, 'failed')
  t.is(sent.reason, 'NO_FILES')
  t.is(b.messages.length, 0)
})

test('a link that takes little at a time still carries everything', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b, 182)
  await air.settle()
  const all = a.carrier.send(near, { text: 'x'.repeat(1000) })
  const one = a.carrier.send(to(b), { text: 'y'.repeat(200) })
  await air.settle(200)
  t.is(all.state, 'sent')
  t.is(one.state, 'delivered')
  t.alike(texts(b).sort(), ['x'.repeat(1000), 'y'.repeat(200)])
})

test('what we do not speak of is passed on when signed, and only then', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const { say, hello, id, who } = stranger(air, a)
  await say(hello())
  const [end] = await air.meet(a, b)
  const notice = sign(packet(0x23, id, b4a.from('n'), { at: air.clock.now() }), who.sign.secret)
  await say({ ...notice, signature: null })
  await say(packet(0x77, id, b4a.from('?'), { at: air.clock.now() }))
  await say(notice)
  const got = end.sent.map((bytes) => decode(bytes)!)
  t.is(got.filter((p) => p.type === 0x23).length, 1)
  t.is(got.find((p) => p.type === 0x23)!.ttl, 6)
  t.is(got.filter((p) => p.type === 0x77).length, 0)
})

test('a name in a file is never a place', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const file = { name: '../../etc/passwd', type: 'text/plain', data: b4a.from('x') }
  a.carrier.send(near, { text: '', file })
  await air.settle()
  t.is(b.messages[0].file!.name, 'passwd')
})

test('the Nostr key someone gives is only taken with proof it is theirs', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const secret = pure.generateSecretKey()
  const sent = a.carrier.share(b.carrier.address, secret)
  await air.settle()
  t.is(sent.state, 'delivered')
  const nostr = pure.getPublicKey(secret)
  // Said both ways, for iPhones and for Android; either can be all there is.
  t.is(b.routes.length, 2)
  t.ok(b.routes.every((r) => r.from === a.carrier.address && r.nostr === nostr))
  t.ok(b.routes.some((r) => r.signed) && b.routes.some((r) => !r.signed))
  t.is(b.messages.length, 0)

  // Said again by someone else, it names a key that isn't theirs.
  const c = air.phone(3, 'mallory')
  await air.meet(c, b)
  const bind = await import('../lib/bitchat/route.ts')
  const stolen = bind.bind(keys(b4a.alloc(32, 1)), secret)
  c.carrier.send(to(b), { text: stolen })
  await air.settle()
  t.is(b.routes.length, 2)
  t.is(bind.bound('[FAVORITED]:nonsense', a.carrier.address), null)

  // As Android says it.
  c.carrier.send(to(b), { text: '[FAVORITED]:' + nip19.npubEncode(nostr) })
  c.carrier.send(to(b), { text: '[FAVORITED]:' })
  c.carrier.send(to(b), { text: '[UNFAVORITED]:' })
  await air.settle()
  t.alike(b.routes.slice(2), [
    { from: c.carrier.address, nostr, signed: false },
    { from: c.carrier.address, nostr: null, signed: false }
  ])
})

test('people the app knows are asked to prove themselves when near', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  b.carrier.keep([a.carrier.address])
  await air.meet(a, b)
  await air.settle()
  a.carrier.send(near, { text: 'me' })
  await air.settle()
  t.alike(b.messages[0].proof, { kind: 'key', key: a.carrier.address })

  const state = JSON.parse(JSON.stringify(b.carrier.toJSON()))
  t.alike(
    state.signers.map((s: string[]) => s[0]),
    [a.carrier.address]
  )
})

test('what is not signed by who it says, too old or from the future is dropped', async (t) => {
  const air = new Air()
  const b = air.phone(2, 'boris')
  const { say, hello, id, who } = stranger(air, b)
  const words = (text: string, at = air.clock.now()) => packet(MESSAGE, id, b4a.from(text), { at })
  const signed = (p: ReturnType<typeof packet>) => sign(p, who.sign.secret)

  await say(signed(words('before hello')))
  await say({ ...hello(), signature: b4a.alloc(64) })
  t.is(b.carrier.peers().length, 0)
  await say(hello())
  await say(words('unsigned'))
  await say({ ...signed(words('signed')), payload: b4a.from('other'), wire: b4a.from('other') })
  await say(signed(words('old', air.clock.now() - 7 * 3600000)))
  await say(signed(words('soon', air.clock.now() + 3600000)))
  t.alike(texts(b), [])
  const good = signed(words('real'))
  await say({ ...good, signature: b4a.alloc(64) })
  await say(good)
  await say(good)
  t.alike(texts(b), ['real'], 'a false copy did not keep it out')
})

test("nobody passes for a key we know, or says someone's goodbye", async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const { say, hello, who } = stranger(air, b)
  await say(hello({ as: a, name: 'not ana' }))
  t.is(b.carrier.peers()[0].name, 'ana')
  const me = idOf(b4a.from(a.carrier.address, 'hex'))
  const at = air.clock.now()
  await say(sign(packet(MESSAGE, me, b4a.from('as ana'), { at }), who.sign.secret))
  await say(sign(packet(LEAVE, me, b4a.from('ana'), { at }), who.sign.secret))
  t.alike(texts(b), [])
  t.is(b.carrier.reaches(to(a)), 'now')
})

test('rubbish, and answers nobody asked for, do nothing', async (t) => {
  const air = new Air()
  const b = air.phone(2, 'boris')
  const { end, say, hello, id, who } = stranger(air, b)
  await say(hello())
  for (let i = 0; i < 200; i++) await end.send(b4a.from(new Uint8Array(i).fill(i * 7)))
  for (const type of [0x04, 0x10, 0x11, 0x20, 0x21, 0x22, 0x77]) {
    for (const size of [0, 1, 32, 64, 96, 300]) {
      await end.send(encode(packet(type, id, b4a.alloc(size, 5), { at: air.clock.now() })))
      const me = idOf(b4a.from(b.carrier.address, 'hex'))
      await end.send(encode(packet(type, id, b4a.alloc(size, 5), { at: air.clock.now(), to: me })))
    }
  }
  await air.wait(2)
  const late = sign(packet(MESSAGE, id, b4a.from('x'), { at: air.clock.now() }), who.sign.secret)
  await say({ ...late, ttl: 0, answer: true })
  t.is(b.messages.length, 0)
  t.is(b.carrier.state, 'on')
})

test('one who floods the chat gets only so many lines in', async (t) => {
  const air = new Air()
  const b = air.phone(2, 'boris', { each: 5 })
  const { say, hello, id, who } = stranger(air, b)
  await say(hello())
  for (let i = 0; i < 20; i++) {
    const p = packet(MESSAGE, id, b4a.from('spam ' + i), { at: air.clock.now() + i })
    await say(sign(p, who.sign.secret))
  }
  t.is(b.messages.length, 5)
})

test('AnyPath sends a file only by a way that takes one', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  await air.meet(a, b)
  const other = new FakeCarrier('other')
  const paths = new AnyPath([other, a.carrier])
  const file = { name: 'a.txt', type: 'text/plain', data: b4a.from('hi') }
  const sent = paths.send(near, { text: '', file })
  t.is(sent.via, 'bitchat')
  t.is(other.sends.length, 0)
  t.is(new AnyPath([other]).send(near, { text: '', file }).reason, 'NO_CARRIER')
})

test('someone is on the mesh by the short form of their key', async (t) => {
  const air = new Air()
  const a = air.phone(1, 'ana')
  const b = air.phone(2, 'boris')
  const [end] = await air.meet(a, b)
  const said = end.sent.map((bytes) => decode(bytes)!.from)
  t.ok(said.includes(meshId(a.carrier.address)))
})
