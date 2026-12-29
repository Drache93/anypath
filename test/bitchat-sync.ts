import '#nostr-globals'
import test from 'brittle'
import b4a from 'b4a'
import { ask, decodeAsk, encodeAsk, has, idOf } from '../lib/bitchat/sync.ts'
import { MESSAGE, packet } from '../lib/bitchat/packet.ts'

const id = (n: number) => b4a.from([...Array(16)].map((_, i) => (n * 31 + i * (n >> 8)) & 0xff))

test('what we have, as the filter Bitchat works out', (t) => {
  // Worked out apart from this code, from Bitchat's own description of it.
  const packets = [...Array(20)].map((_, n) => ({ at: n, id: b4a.alloc(16, n) }))
  const wanted = decodeAsk(ask(packets))!
  t.is(wanted.p, 7)
  t.is(wanted.m, 2560)
  t.is(b4a.toString(wanted.data, 'hex'), '354e090e52b1bcedda2f1595842cc8c280456b4108c0')
  t.is(wanted.since, 0)
  t.ok(wanted.announcements && wanted.messages)
  const there = has(wanted)
  t.ok(packets.every((p) => there(p.id)))
  const others = [...Array(1000)].filter((_, n) => there(id(n + 300))).length
  t.ok(others < 40, 'few others seem to be there')
})

test('having nothing asks for everything', (t) => {
  const wanted = decodeAsk(ask([]))!
  t.is(wanted.m, 1)
  t.absent(has(wanted)(id(1)))
})

test('more than fits: the newest, and from when', (t) => {
  const packets = [...Array(1000)].map((_, n) => ({ at: 1000 + n, id: id(n + 256) }))
  const bytes = ask(packets)
  const wanted = decodeAsk(bytes)!
  t.ok(wanted.data.byteLength <= 400)
  t.ok(wanted.since > 1500)
  const there = has(wanted)
  t.ok(packets.filter((p) => p.at >= wanted.since).every((p) => there(p.id)))
  t.alike(encodeAsk(wanted), bytes)
})

test('an ask that is not one, and one made to be slow', (t) => {
  const bytes = ask([{ at: 1, id: id(1) }])
  for (let i = 0; i < bytes.byteLength; i++) decodeAsk(bytes.subarray(0, i))
  t.is(decodeAsk(b4a.alloc(0)), null)
  const good = decodeAsk(bytes)!
  t.is(decodeAsk(encodeAsk({ ...good, p: 33 })), null)
  t.is(decodeAsk(encodeAsk({ ...good, data: b4a.alloc(1025) })), null)
  const ones = decodeAsk(encodeAsk({ ...good, m: 0xffffffff, data: b4a.alloc(1024, 255) }))!
  t.absent(has(ones)(id(1)))
})

test('a packet goes by the same name whichever way it came', (t) => {
  const p = packet(MESSAGE, '1122334455667788', b4a.from('hi'), { at: 5 })
  t.alike(idOf({ ...p, ttl: 1, answer: true, signature: b4a.alloc(64) }), idOf(p))
  t.unlike(idOf({ ...p, at: 6 }), idOf(p))
})
