import test from 'brittle'
import b4a from 'b4a'
import '#nostr-globals'
import vectors from './bitchat/noise-vectors.json' with { type: 'json' }
import { x25519 } from '@noble/curves/ed25519.js'
import { Handshake, generate } from '../lib/bitchat/noise.ts'

const hex = (s: string) => b4a.from(s, 'hex')
const pair = (s: string) => ({ secret: hex(s), publicKey: x25519.getPublicKey(hex(s)) })

function shake() {
  const a = new Handshake(generate(), true)
  const b = new Handshake(generate(), false)
  b.read(a.write())
  a.read(b.write())
  b.read(a.write())
  return { a, b, ours: a.split(), theirs: b.split() }
}

test("Bitchat's published Noise examples, byte for byte", (t) => {
  for (const v of vectors as any[]) {
    const prologue = hex(v.init_prologue)
    const a = new Handshake(pair(v.init_static), true, {
      prologue,
      ephemeral: pair(v.init_ephemeral)
    })
    const b = new Handshake(pair(v.resp_static), false, {
      prologue,
      ephemeral: pair(v.resp_ephemeral)
    })
    for (let i = 0; i < 3; i++) {
      const [from, to] = i % 2 === 0 ? [a, b] : [b, a]
      const said = from.write(hex(v.messages[i].payload))
      t.alike(said, hex(v.messages[i].ciphertext))
      t.alike(to.read(said), hex(v.messages[i].payload))
    }
    t.ok(a.done && b.done)
    if (v.handshake_hash) t.alike(b4a.from(a.hash), hex(v.handshake_hash))
    t.alike(b.hash, a.hash)
    t.ok(b4a.equals(a.remote!, pair(v.resp_static).publicKey))
    t.ok(b4a.equals(b.remote!, pair(v.init_static).publicKey))

    const sessions = [a.split(), b.split()]
    v.messages.slice(3).forEach((m: any, i: number) => {
      // In the examples whoever is next goes on writing, turn about.
      const [from, to] = i % 2 === 0 ? [sessions[1], sessions[0]] : sessions
      const sealed = from.seal(hex(m.payload))
      t.alike(sealed.subarray(4), hex(m.ciphertext))
      t.alike(to.open(sealed), hex(m.payload))
    })
  }
})

test('the three messages are the sizes Bitchat expects', (t) => {
  const a = new Handshake(generate(), true)
  const b = new Handshake(generate(), false)
  const one = a.write()
  b.read(one)
  const two = b.write()
  a.read(two)
  t.alike([one.byteLength, two.byteLength, a.write().byteLength], [32, 96, 64])
})

test('late and lost messages are fine; the same one twice, or changed, is not', (t) => {
  const { ours, theirs } = shake()
  const sealed = [0, 1, 2, 3].map((n) => ours.seal(b4a.from([n])))
  t.alike(theirs.open(sealed[3]), b4a.from([3]))
  t.alike(theirs.open(sealed[1]), b4a.from([1]))
  t.is(theirs.open(sealed[1]), null)
  const changed = b4a.from(sealed[0])
  changed[6] ^= 1
  t.is(theirs.open(changed), null)
  t.alike(theirs.open(sealed[0]), b4a.from([0]), 'the real one still counts')
  t.is(theirs.open(b4a.alloc(3)), null)
  t.is(ours.open(sealed[2]), null, 'not its own')

  for (let i = 0; i < 3000; i++) theirs.open(ours.seal(b4a.alloc(1)))
  t.is(theirs.open(sealed[2]), null, 'too long ago')
  t.ok(theirs._seen.size <= 2049)
})

test('a key that gives nothing is refused', (t) => {
  const b = new Handshake(generate(), false)
  b.read(b4a.alloc(32))
  t.exception(() => b.write())
  t.exception(() => new Handshake(generate(), false).read(b4a.alloc(31)))
})
