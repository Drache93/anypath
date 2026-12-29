import b4a from 'b4a'
import { FRAGMENT, HEADER, ID, decode, encode, most } from './packet.ts'
import type { Packet } from './packet.ts'

// A packet too long for a link goes in pieces, each a packet of its own, and
// is put back together at the other end.

const PIECE_HEADER = 13
const MOST_PIECES = 10000
const LEAST_CHUNK = 64
// What each piece holds, as Bitchat cuts them, where the link takes that.
const CHUNK = 469

const IDLE = 30000
const LIFE = 5 * 60000

interface Building {
  from: string
  // Of the packet, as its pieces say.
  type: number
  total: number
  pieces: Map<number, Uint8Array>
  size: number
  since: number
  last: number
}

// The packet's pieces for a link that carries `max` bytes at a time.
export function fragment(p: Packet, max: number, id: Uint8Array): Packet[] {
  const bytes = encode(p)
  const around = HEADER + ID + (p.to === null && !p.all ? 0 : ID) + PIECE_HEADER
  const chunk = Math.max(LEAST_CHUNK, Math.min(CHUNK, max - around))
  const total = Math.ceil(bytes.byteLength / chunk)
  const pieces: Packet[] = []
  for (let i = 0; i < total; i++) {
    const head = b4a.from([...id, i >> 8, i & 0xff, total >> 8, total & 0xff, p.type])
    const payload = b4a.concat([head, bytes.subarray(i * chunk, (i + 1) * chunk)])
    pieces.push({
      version: 1,
      type: FRAGMENT,
      ttl: p.ttl,
      at: p.at,
      from: p.from,
      to: p.to,
      all: p.all,
      route: [],
      payload,
      wire: payload,
      compressed: false,
      answer: p.answer,
      signature: null
    })
  }
  return pieces
}

// Pieces put together. What's held is bounded in how many packets, how many
// for one sender, how many bytes, and how long.
export class Assembler {
  now: () => number
  most: number
  each: number
  bytes: number
  size: number
  _building: Map<string, Building>

  constructor(opts: { now?: () => number; most?: number; each?: number; bytes?: number } = {}) {
    this.now = opts.now ?? Date.now
    this.most = opts.most ?? 64
    this.each = opts.each ?? 8
    this.bytes = opts.bytes ?? 8 * 1024 * 1024
    this.size = 0
    this._building = new Map()
  }

  // The whole packet once its last piece is here, else null.
  take(p: Packet): Packet | null {
    const { payload } = p
    if (payload.byteLength <= PIECE_HEADER) return null
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
    const index = view.getUint16(ID)
    const total = view.getUint16(ID + 2)
    const type = payload[ID + 4]
    if (total === 0 || total > MOST_PIECES || index >= total || type === FRAGMENT) return null

    this.expire()
    const now = this.now()
    const key = p.from + ':' + (p.to ?? '') + ':' + b4a.toString(payload.subarray(0, ID), 'hex')
    let building = this._building.get(key)
    if (building === undefined) {
      this._room(p.from)
      building = { from: p.from, type, total, pieces: new Map(), size: 0, since: now, last: now }
      this._building.set(key, building)
    }
    if (building.total !== total || building.type !== type) return null
    if (building.pieces.has(index)) return null

    const piece = b4a.from(payload.subarray(PIECE_HEADER))
    if (building.size + piece.byteLength > most(type) + 4096) {
      this._drop(key)
      return null
    }
    building.pieces.set(index, piece)
    building.size += piece.byteLength
    building.last = now
    this.size += piece.byteLength
    if (building.pieces.size < total) {
      while (this.size > this.bytes) this._drop(this._building.keys().next().value!)
      return null
    }

    this._drop(key)
    const parts: Uint8Array[] = []
    for (let i = 0; i < total; i++) parts.push(building.pieces.get(i)!)
    const whole = decode(b4a.concat(parts))
    // It must be what its pieces said: who from, who to, and what kind.
    if (whole === null || whole.type !== type) return null
    // An iPhone sends us what we missed in pieces to us, whoever it was to.
    if (whole.from !== p.from || (whole.to !== p.to && whole.to !== null)) return null
    return whole
  }

  expire(): void {
    const now = this.now()
    for (const [key, building] of this._building) {
      if (now - building.last > IDLE || now - building.since > LIFE) this._drop(key)
    }
  }

  // Space for one more: the oldest of the same sender's goes first, so one
  // who starts many crowds out only their own.
  _room(from: string): void {
    const theirs = [...this._building].filter(([, b]) => b.from === from)
    if (theirs.length >= this.each) this._drop(theirs[0][0])
    else if (this._building.size >= this.most) this._drop(this._building.keys().next().value!)
  }

  _drop(key: string): void {
    const building = this._building.get(key)
    if (building === undefined) return
    this.size -= building.size
    this._building.delete(key)
  }
}
