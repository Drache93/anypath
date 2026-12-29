import test from 'brittle'
import b4a from 'b4a'
import fflate from '../lib/bitchat/inflate.cjs'
import vectors from './bitchat/wire-vectors.json' with { type: 'json' }
import {
  MESSAGE,
  decode,
  encode,
  frame,
  length,
  packet,
  pad,
  signed,
  signingBlock,
  wireBlock
} from '../lib/bitchat/packet.ts'
import { verify } from '../lib/bitchat/keys.ts'

const hex = (s: string) => b4a.from(s, 'hex')
const ALICE = '1122334455667788'

test("Bitchat's own packets are read, padded or not, and written the same", (t) => {
  for (const v of vectors.binaryProtocol.frames as any[]) {
    for (const bytes of [v.unpaddedHex, v.paddedHex]) {
      const p = decode(hex(bytes))!
      t.is(p.type, v.type, v.name)
      t.is(p.ttl, v.ttl)
      t.is(p.at, v.timestampMillis)
      t.is(p.from, v.senderID)
      t.is(p.to, v.recipientID ?? null)
      t.alike(p.route, v.route ?? [])
      t.alike(p.payload, hex(v.payloadHex))
      t.is(p.answer, v.isRSR)
      t.alike(p.signature, v.signatureHex ? hex(v.signatureHex) : null)
      t.alike(encode(p), hex(v.unpaddedHex))
    }
    t.is(length(hex(v.unpaddedHex)), v.unpaddedHex.length / 2)
  }
})

test("compressed by someone else's app: read, checked and passed on as it came", (t) => {
  for (const v of vectors.wirePayloadInterop.cases as any[]) {
    const p = decode(hex(v.wireFrameHex))!
    t.is(b4a.toString(p.payload), v.payloadUTF8, v.name)
    t.is(p.compressed, v.isCompressedOnWire)
    t.alike(signed(p)[0], hex(v.signingPreimageHex))
    t.ok(verify(p, hex(vectors.inputs.signingPublicKey)))

    const relayed = encode({ ...p, ttl: v.relayTTL, answer: v.relayIsRSR })
    t.alike(relayed, hex(v.relayedWireFrameHex))
  }
})

test('padding for the link and for signing', (t) => {
  for (const v of vectors.padding.pkcs7Samples) {
    t.alike(pad(hex(v.inputHex), v.targetLength), hex(v.paddedHex))
  }
  for (const v of vectors.padding.wireBlockSizes) t.is(wireBlock(v.inputLength), v.targetLength)
  for (const v of vectors.padding.signingBlockSizes) {
    t.is(signingBlock(v.inputLength), v.targetLength)
  }
})

test('only encrypted packets are padded on a link', (t) => {
  t.is(frame(packet(0x11, ALICE, b4a.alloc(40), { to: ALICE })).byteLength, 256)
  t.is(frame(packet(MESSAGE, ALICE, b4a.alloc(40))).byteLength, 14 + 8 + 40)
})

test('what is not exactly a packet is refused', (t) => {
  const good = encode(packet(MESSAGE, ALICE, b4a.from('hello'), { at: 1 }))
  t.ok(decode(good))
  t.is(decode(b4a.alloc(0)), null)
  t.is(decode(good.subarray(0, good.byteLength - 1)), null)
  t.is(decode(b4a.concat([good, b4a.from([9])])), null)
  t.is(decode(b4a.concat([b4a.from([3]), good.subarray(1)])), null)
  for (let i = 0; i < good.byteLength; i++) decode(good.subarray(0, i))

  const huge = b4a.from(good)
  huge[1] = 0x20
  huge[12] = 0xff
  t.is(length(huge), -1)

  const late = b4a.from(good)
  late[3] = 0xff
  t.is(decode(late), null, 'a time no clock can hold')
})

test('compressed bytes that grow past what they say, or past the limit, are refused', (t) => {
  const text = b4a.alloc(5000, 97)
  const p = packet(MESSAGE, ALICE, text, { at: 1 })
  p.compressed = true
  p.wire = fflate.deflateSync(text)
  t.alike(decode(encode(p))!.payload, text)

  t.is(decode(encode({ ...p, payload: text.subarray(0, 100) })), null, 'says less')
  t.is(decode(encode({ ...p, payload: b4a.alloc(6000) })), null, 'says more')
  t.is(decode(encode({ ...p, wire: b4a.from('not deflate') })), null)
  const bomb = { ...p, version: 2 as const, payload: b4a.alloc(3000000) }
  t.is(decode(encode(bomb)), null)
})
