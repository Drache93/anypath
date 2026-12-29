import test from 'brittle'
import b4a from 'b4a'
import vectors from './bitchat/wire-vectors.json' with { type: 'json' }
import * as payloads from '../lib/bitchat/payloads.ts'
import { idOf } from '../lib/bitchat/keys.ts'
import { Assembler, fragment } from '../lib/bitchat/fragments.ts'
import { MESSAGE, decode, encode, packet } from '../lib/bitchat/packet.ts'
import { Reader } from '../lib/bitchat/link.ts'
import { clock } from './fake.ts'

const hex = (s: string) => b4a.from(s, 'hex')
const v = vectors as any
const ALICE = v.inputs.senderID

test("Bitchat's own announcements", (t) => {
  for (const c of v.announcementPacket.cases) {
    const a = payloads.decodeAnnouncement(hex(c.encodedHex))!
    t.is(a.name, c.nickname)
    t.alike(a.noise, hex(c.noisePublicKey))
    t.alike(a.sign, hex(c.signingPublicKey))
    t.alike(a.near, c.directNeighbors ?? [])
    t.is(a.can, c.capabilitiesRawValue ?? null)
    if (c.bridgeGeohash === undefined) {
      t.alike(payloads.encodeAnnouncement(a), hex(c.encodedHex))
    }
    for (let i = 0; i < c.encodedHex.length / 2; i++) {
      payloads.decodeAnnouncement(hex(c.encodedHex).subarray(0, i))
    }
  }
  t.is(payloads.decodeAnnouncement(b4a.from([1, 200, 1])), null)
})

test('who someone is comes from their key', (t) => {
  t.is(idOf(hex(v.peerID.publicKeyHex)), v.peerID.shortPeerID)
})

test('what an app can do', (t) => {
  for (const c of v.peerCapabilities.cases) {
    t.alike(payloads.encodeCan(c.rawValue), hex(c.encodedHex))
    t.is(payloads.decodeCan(hex(c.encodedHex)), c.rawValue)
  }
  const s = v.authenticatedPeerStatePacket
  const state = payloads.decodeState(hex(s.encodedHex))!
  t.is(state.can, s.capabilitiesRawValue)
  t.alike(state.sign, hex(s.signingPublicKey))
  t.alike(payloads.encodeState(state.can, state.sign), hex(s.encodedHex))
  t.is(payloads.decodeState(hex(s.encodedHex).subarray(0, 20)), null)
})

test('private messages and what is inside an encrypted packet', (t) => {
  const m = v.privateMessagePacket
  t.alike(payloads.decodeText(hex(m.encodedHex)), { id: m.messageID, text: m.content })
  t.alike(payloads.encodeText(m.messageID, m.content), hex(m.encodedHex))
  t.is(payloads.decodeText(hex(m.encodedHex).subarray(0, 20)), null)

  for (const c of v.noisePayload.cases) {
    const inner = payloads.decodeInner(hex(c.encodedHex))!
    t.is(inner.type, c.typeByte)
    t.alike(inner.body, hex(c.bodyHex))
    t.alike(payloads.encodeInner(inner.type, inner.body), hex(c.encodedHex))
  }
  t.is(payloads.decodeInner(hex(v.noisePayload.legacyPrivateFileAliasHex))!.type, 0x20)
  t.is(payloads.decodeInner(b4a.alloc(0)), null)
})

test('files', (t) => {
  const f = v.filePacket
  const file = payloads.decodeFile(hex(f.encodedHex))!
  t.alike(file, { name: f.fileName, type: f.mimeType, data: hex(f.contentHex) })
  t.alike(payloads.encodeFile(file), hex(f.encodedHex))
  t.is(payloads.decodeFile(hex(f.encodedHex).subarray(0, 40)), null)
  t.is(payloads.decodeFile(b4a.alloc(0)), null)
})

test('only photos and recordings with a name of their own can be said to have arrived', (t) => {
  const uuid = '7F1E2D3C-0000-4000-8000-0123456789AB'
  const id = payloads.fileId(ALICE, 'ff00ff00ff00ff00', `img_20260101_${uuid}.jpg`)
  t.ok(/^media-[0-9a-f]{32}$/.test(id!))
  t.ok(payloads.fileId(ALICE, 'ff00ff00ff00ff00', `voice_${uuid}.m4a`))
  t.ok(payloads.fileId(ALICE, 'ff00ff00ff00ff00', 'voice_0123456789abcdef.m4a'))
  for (const name of [null, 'notes.pdf', 'img_1.jpg', `img_${uuid}.m4a`, `a/img_${uuid}.jpg`]) {
    t.is(payloads.fileId(ALICE, 'ff00ff00ff00ff00', name), null)
  }
})

test("a message in Bitchat's own pieces comes back whole, in any order", (t) => {
  const f = v.fragmentation
  const inner = decode(hex(f.innerFrameHex))!
  t.alike(inner.payload, hex(f.innerPayloadHex))
  const assembler = new Assembler()
  const pieces = f.fragmentPayloadsHex.map((p: string) =>
    packet(0x20, f.senderID, hex(p), { at: f.timestampMillis })
  )
  t.is(assembler.take(pieces[2]), null)
  t.is(assembler.take(pieces[2]), null)
  t.is(assembler.take(pieces[0]), null)
  t.alike(assembler.take(pieces[1]), inner)
  t.is(assembler.size, 0)

  const ours = fragment(inner, f.chunkSize + 14 + 8 + 13, hex(f.fragmentIDHex))
  t.alike(
    ours.map((p) => b4a.toString(p.payload, 'hex')),
    f.fragmentPayloadsHex
  )
})

test('pieces are only held so long, and so many', (t) => {
  const c = clock()
  const assembler = new Assembler({ now: c.now, each: 2, most: 4 })
  const start = (from: string, n: number) => {
    const p = packet(MESSAGE, from, b4a.alloc(400, n), { at: 1 })
    return fragment(p, 200, b4a.alloc(8, n))
  }
  const first = start(ALICE, 1)
  assembler.take(first[0])
  c.tick(31000)
  assembler.take(first[1])
  t.is(assembler.take(first[2]), null, 'the first is long gone')

  for (let n = 2; n < 6; n++) assembler.take(start(ALICE, n)[0])
  t.is(assembler._building.size, 2)
  for (let n = 1; n < 9; n++) assembler.take(start('00000000000000' + '0' + n, n)[0])
  t.is(assembler._building.size, 4)

  const lying = start(ALICE, 7).map((p) => ({ ...p, from: 'aaaaaaaaaaaaaaaa' }))
  for (const p of lying) t.is(assembler.take(p), null, 'not who its pieces say')
})

test('a link hands over packets whole, split, together or padded', (t) => {
  const c = clock()
  const a = packet(MESSAGE, ALICE, b4a.from('one'), { at: 1 })
  const b = packet(MESSAGE, ALICE, b4a.from('two'), { at: 2 })
  const texts = (all: { payload: Uint8Array }[]) => all.map((p) => b4a.toString(p.payload))

  const reader = new Reader({ now: c.now })
  t.alike(texts(reader.read(encode(a))), ['one'])
  t.alike(texts(reader.read(b4a.concat([encode(a), encode(b)]))), ['one', 'two'])

  t.alike(reader.read(encode(a).subarray(0, 10)), [])
  t.alike(texts(reader.read(encode(a).subarray(10))), ['one'])

  t.alike(reader.read(encode(a).subarray(0, 20)), [])
  c.tick(6000)
  t.alike(texts(reader.read(encode(b))), ['two'], 'the rest never came')

  t.alike(reader.read(b4a.from('rubbish that is no packet')), [])
  t.alike(texts(reader.read(encode(b))), ['two'])
})

test('long words are split where there is a space, and never inside a letter', (t) => {
  t.alike(payloads.split('short', 255), ['short'])
  const parts = payloads.split('дума '.repeat(100).trim(), 255)
  t.ok(parts.length > 3 && parts.every((p) => b4a.byteLength(p) <= 255))
  t.is(parts.join(' '), 'дума '.repeat(100).trim())
  t.is(payloads.split('🙂'.repeat(100), 255).join(''), '🙂'.repeat(100))
})
