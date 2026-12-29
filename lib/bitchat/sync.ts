import '#nostr-globals'
import { sha256 } from '@noble/hashes/sha2.js'
import b4a from 'b4a'
import { fields } from './payloads.ts'
import type { Packet } from './packet.ts'

// Catching up on what was said to everyone while we were out of range: we say
// roughly what we have, as a filter a few hundred bytes long, and whoever is
// linked sends what isn't in it.

// One in a hundred is wrongly said to be here already, and comes next time.
const P = 7
const MOST_P = 32
const MOST_BYTES = 400
const MOST_TAKEN = 1024
// Announcements and messages, as bits.
export const EVERYTHING = 0x03
const ANNOUNCEMENTS = 0x01
const MESSAGES = 0x02

export interface Ask {
  p: number
  m: number
  data: Uint8Array
  announcements: boolean
  messages: boolean
  // The filter covers nothing from before this (ms).
  since: number
}

// What a packet goes by here: 16 bytes of its hash, whatever its way.
export function idOf(p: Packet): Uint8Array {
  const at = b4a.alloc(8)
  const view = new DataView(at.buffer, at.byteOffset, 8)
  view.setUint32(0, Math.floor(p.at / 0x100000000))
  view.setUint32(4, p.at >>> 0)
  const all = [b4a.from([p.type]), b4a.from(p.from, 'hex'), at, p.payload]
  return b4a.from(sha256(b4a.concat(all)).subarray(0, 16))
}

function bucket(id: Uint8Array, m: number): number {
  if (m <= 1) return 0
  const hash = sha256(id)
  const view = new DataView(hash.buffer, hash.byteOffset, 8)
  const big = view.getBigUint64(0) & 0x7fffffffffffffffn
  return Number(big % BigInt(m)) || 1
}

// A filter over packets, newest first: over as many as fit.
export function ask(packets: { at: number; id: Uint8Array }[]): Uint8Array {
  const sorted = [...packets].sort((a, b) => b.at - a.at)
  let count = Math.min(sorted.length, Math.floor((MOST_BYTES * 8) / (P + 2)))
  const m = Math.max(1, count * 2 ** P)
  let data: Uint8Array = b4a.alloc(0)
  while (count > 0) {
    data = write(sorted.slice(0, count).map((p) => bucket(p.id, m)))
    if (data.byteLength <= MOST_BYTES) break
    count = Math.floor((count * 9) / 10)
  }
  const since = count > 0 && count < sorted.length ? sorted[count - 1].at : 0
  return encodeAsk({ p: P, m, data, announcements: true, messages: true, since })
}

export function encodeAsk(a: Ask): Uint8Array {
  const put = (type: number, value: Uint8Array) =>
    b4a.concat([b4a.from([type, value.byteLength >> 8, value.byteLength & 0xff]), value])
  const m = b4a.alloc(4)
  new DataView(m.buffer, m.byteOffset, 4).setUint32(0, a.m)
  const types = (a.announcements ? ANNOUNCEMENTS : 0) | (a.messages ? MESSAGES : 0)
  const parts = [
    put(0x01, b4a.from([a.p])),
    put(0x02, m),
    put(0x03, a.data),
    put(0x04, b4a.from([types]))
  ]
  if (a.since > 0) {
    const since = b4a.alloc(8)
    const view = new DataView(since.buffer, since.byteOffset, 8)
    view.setUint32(0, Math.floor(a.since / 0x100000000))
    view.setUint32(4, a.since >>> 0)
    parts.push(put(0x05, since))
  }
  return b4a.concat(parts)
}

export function decodeAsk(bytes: Uint8Array): Ask | null {
  const all = fields(bytes, 2)
  if (all === null) return null
  let p = 0
  let m = 0
  let data: Uint8Array | null = null
  let types = EVERYTHING
  let since = 0
  for (const { type, value } of all) {
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength)
    if (type === 0x01 && value.byteLength === 1) p = value[0]
    else if (type === 0x02 && value.byteLength === 4) m = view.getUint32(0)
    else if (type === 0x03) data = value
    else if (type === 0x04 && value.byteLength > 0) types = value[0]
    else if (type === 0x05 && value.byteLength === 8) {
      since = view.getUint32(0) * 0x100000000 + view.getUint32(4)
    }
  }
  if (p < 1 || p > MOST_P || m === 0 || data === null || data.byteLength > MOST_TAKEN) return null
  return {
    p,
    m,
    data,
    announcements: (types & ANNOUNCEMENTS) !== 0,
    messages: (types & MESSAGES) !== 0,
    since
  }
}

// Whether they have a packet already, by its id.
export function has(a: Ask): (id: Uint8Array) => boolean {
  const there = read(a)
  return (id) => there.has(bucket(id, a.m))
}

// Golomb-Rice: each number as how far it is from the one before.
function write(values: number[]): Uint8Array {
  const sorted = [...new Set(values)].sort((a, b) => a - b)
  const bits: number[] = []
  let last = 0
  for (const value of sorted) {
    const gap = value - last - 1
    last = value
    for (let q = Math.floor(gap / 2 ** P); q > 0; q--) bits.push(1)
    bits.push(0)
    for (let i = P - 1; i >= 0; i--) bits.push((gap >> i) & 1)
  }
  const out = b4a.alloc(Math.ceil(bits.length / 8))
  bits.forEach((bit, i) => {
    if (bit) out[i >> 3] |= 0x80 >> (i & 7)
  })
  return out
}

function read(a: Ask): Set<number> {
  const found = new Set<number>()
  const end = a.data.byteLength * 8
  let i = 0
  let last = 0
  const bit = () => (a.data[i >> 3] >> (7 - (i++ & 7))) & 1
  while (i < end) {
    let gap = 0
    while (i < end && bit() === 1) gap++
    if (end - i < a.p) break
    for (let n = 0; n < a.p; n++) gap = gap * 2 + bit()
    last += gap + 1
    if (last >= a.m) break
    found.add(last)
  }
  return found
}
