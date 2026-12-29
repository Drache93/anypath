import '#nostr-globals'
import { sha256 } from '@noble/hashes/sha2.js'
import b4a from 'b4a'
import { ID } from './packet.ts'

// What Bitchat's packets hold: fields one after another, each its type, its
// length and itself. All of it is someone's word until something proves it.

// What an app says it can do, as bits. Only those here matter to us.
export const FILES = 0x100
export const FILE_RECEIPTS = 0x200

// What's inside an encrypted message, by its first byte.
export const TEXT = 0x01
export const READ = 0x02
export const DELIVERED = 0x03
export const PRIVATE_FILE = 0x20
const PRIVATE_FILE_OLD = 0x09
export const STATE = 0x21
export const ROUTE_EXCHANGE = 0x22

const KEY = 32
const MOST_NAME = 255
const MOST_NEIGHBOURS = 10
export const MOST_FILE = 1024 * 1024
// Most bytes of words in one private message: its length is one byte.
export const MOST_TEXT = 255

export interface Announcement {
  name: string
  noise: Uint8Array
  sign: Uint8Array
  // Who it's linked to, by id.
  near: string[]
  // What it says it can do, or null for an app from before that.
  can: number | null
}

export interface Attached {
  name: string | null
  type: string | null
  data: Uint8Array
}

interface Field {
  type: number
  value: Uint8Array
}

function field(type: number, value: Uint8Array): Uint8Array {
  return b4a.concat([b4a.from([type, value.byteLength]), value])
}

function field16(type: number, value: Uint8Array): Uint8Array {
  const size = value.byteLength
  return b4a.concat([b4a.from([type, size >> 8, size & 0xff]), value])
}

// The fields with a length of `width` bytes, or null if one runs past the end.
export function fields(bytes: Uint8Array, width: 1 | 2): Field[] | null {
  const found: Field[] = []
  let i = 0
  while (i < bytes.byteLength) {
    if (bytes.byteLength - i < 1 + width) return null
    const type = bytes[i++]
    let size = bytes[i++]
    if (width === 2) size = size * 256 + bytes[i++]
    if (bytes.byteLength - i < size) return null
    found.push({ type, value: bytes.subarray(i, i + size) })
    i += size
  }
  return found
}

// Bits as bytes, least first, no more than it takes.
export function encodeCan(can: number): Uint8Array {
  const bytes: number[] = []
  do {
    bytes.push(can % 256)
    can = Math.floor(can / 256)
  } while (can > 0)
  return b4a.from(bytes)
}

// Those past the first six bytes are none we know.
export function decodeCan(bytes: Uint8Array): number {
  let can = 0
  for (let i = Math.min(bytes.byteLength, 6) - 1; i >= 0; i--) can = can * 256 + bytes[i]
  return can
}

export function encodeAnnouncement(a: Announcement): Uint8Array {
  const parts = [
    field(0x01, b4a.from(cut(a.name, MOST_NAME))),
    field(0x02, a.noise),
    field(0x03, a.sign)
  ]
  const near = a.near.slice(0, MOST_NEIGHBOURS)
  if (near.length > 0) parts.push(field(0x04, b4a.from(near.join(''), 'hex')))
  if (a.can !== null) parts.push(field(0x05, encodeCan(a.can)))
  return b4a.concat(parts)
}

export function decodeAnnouncement(bytes: Uint8Array): Announcement | null {
  const all = fields(bytes, 1)
  if (all === null) return null
  let name: string | null = null
  let noise: Uint8Array | null = null
  let sign: Uint8Array | null = null
  let near: string[] = []
  let can: number | null = null

  for (const { type, value } of all) {
    if (type === 0x01) name = b4a.toString(value)
    else if (type === 0x02) noise = b4a.from(value)
    else if (type === 0x03) sign = b4a.from(value)
    else if (type === 0x04) near = ids(value)
    else if (type === 0x05) can = decodeCan(value)
  }
  if (name === null || noise?.byteLength !== KEY || sign?.byteLength !== KEY) return null
  return { name, noise, sign, near, can }
}

function ids(bytes: Uint8Array): string[] {
  const found: string[] = []
  for (let i = 0; i + ID <= bytes.byteLength && found.length < MOST_NEIGHBOURS; i += ID) {
    found.push(b4a.toString(bytes.subarray(i, i + ID), 'hex'))
  }
  return found
}

// What each side says of itself once encrypted: what it can do, and the key it
// signs with, so nobody else's can pass for it.
export function encodeState(can: number, sign: Uint8Array): Uint8Array {
  return b4a.concat([b4a.from([1]), field(0x01, encodeCan(can)), field(0x02, sign)])
}

export function decodeState(bytes: Uint8Array): { can: number; sign: Uint8Array } | null {
  if (bytes[0] !== 1) return null
  const all = fields(bytes.subarray(1), 1)
  if (all === null) return null
  const can = all.filter((f) => f.type === 0x01)
  const sign = all.filter((f) => f.type === 0x02)
  if (can.length !== 1 || sign.length !== 1) return null
  if (can[0].value.byteLength === 0 || sign[0].value.byteLength !== KEY) return null
  return { can: decodeCan(can[0].value), sign: b4a.from(sign[0].value) }
}

export function encodeText(id: string, text: string): Uint8Array {
  return b4a.concat([field(0x00, b4a.from(id)), field(0x01, b4a.from(text))])
}

export function decodeText(bytes: Uint8Array): { id: string; text: string } | null {
  let id: string | null = null
  let text: string | null = null
  let i = 0
  while (bytes.byteLength - i >= 2) {
    const type = bytes[i++]
    let size = bytes[i++]
    // The longer form, which Bitchat writes only over Nostr.
    if (type === 0x02) size = size * 256 + (bytes[i++] ?? 0)
    if (type > 0x02 || bytes.byteLength - i < size) return null
    const value = b4a.toString(bytes.subarray(i, i + size))
    if (type === 0x00) id = value
    else text = value
    i += size
  }
  return id === null || id === '' || text === null ? null : { id, text }
}

export function encodeFile(file: Attached): Uint8Array {
  const size = b4a.alloc(4)
  new DataView(size.buffer, size.byteOffset, 4).setUint32(0, file.data.byteLength)
  const parts: Uint8Array[] = []
  if (file.name !== null) parts.push(field16(0x01, b4a.from(file.name)))
  parts.push(field16(0x02, size))
  if (file.type !== null) parts.push(field16(0x03, b4a.from(file.type)))
  // What it holds has a length of four bytes, where all others have two.
  parts.push(b4a.from([0x04]), size, file.data)
  return b4a.concat(parts)
}

export function decodeFile(bytes: Uint8Array): Attached | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.byteLength
  let name: string | null = null
  let type: string | null = null
  const data: Uint8Array[] = []
  let i = 0
  while (i < end) {
    const kind = bytes[i++]
    let size = -1
    if (kind === 0x04 && end - i >= 4 && view.getUint32(i) <= end - i - 4) {
      size = view.getUint32(i)
      i += 4
    } else if (end - i >= 2) {
      // Older apps gave every field two.
      size = view.getUint16(i)
      i += 2
    }
    if (size < 0 || end - i < size) return null
    const value = bytes.subarray(i, i + size)
    i += size
    if (kind === 0x01) name = b4a.toString(value)
    else if (kind === 0x03) type = b4a.toString(value)
    else if (kind === 0x04) data.push(value)
  }
  const whole = b4a.concat(data)
  if (whole.byteLength === 0 || whole.byteLength > MOST_FILE) return null
  return { name, type, data: whole }
}

export function encodeInner(type: number, body: Uint8Array): Uint8Array {
  return b4a.concat([b4a.from([type]), body])
}

export function decodeInner(bytes: Uint8Array): { type: number; body: Uint8Array } | null {
  if (bytes.byteLength === 0) return null
  const type = bytes[0] === PRIVATE_FILE_OLD ? PRIVATE_FILE : bytes[0]
  return { type, body: bytes.subarray(1) }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const BURST = /^voice_[0-9a-f]{16}$/i

// What a private photo or recording goes by for both ends, so it can be said
// to have arrived: worked out from its name, and only for names that are
// never used twice. Null for any other file.
export function fileId(from: string, to: string, name: string | null): string | null {
  const match = name === null ? null : /^((?:img|voice)_[^/]*)\.(jpe?g|m4a)$/i.exec(name)
  if (name === null || match === null) return null
  const [, stem, kind] = match
  const voice = stem.startsWith('voice_')
  if (!voice && !stem.startsWith('img_')) return null
  if (voice !== (kind.toLowerCase() === 'm4a')) return null
  if (!UUID.test(stem.slice(stem.lastIndexOf('_') + 1)) && !BURST.test(stem)) return null

  const parts: Uint8Array[] = [b4a.from('bitchat-private-media-message-v1')]
  for (const value of [from, to, name]) {
    const bytes = b4a.from(value)
    const size = b4a.alloc(4)
    new DataView(size.buffer, size.byteOffset, 4).setUint32(0, bytes.byteLength)
    parts.push(size, bytes)
  }
  return 'media-' + b4a.toString(sha256(b4a.concat(parts)), 'hex').slice(0, 32)
}

// Words cut to so many bytes, never inside a letter.
export function cut(text: string, most: number): string {
  if (b4a.byteLength(text) <= most) return text
  let out = ''
  let size = 0
  for (const letter of text) {
    size += b4a.byteLength(letter)
    if (size > most) break
    out += letter
  }
  return out
}

// A message in parts that each fit, broken at a space where there's one.
export function split(text: string, most: number): string[] {
  const parts: string[] = []
  while (b4a.byteLength(text) > most) {
    const fits = cut(text, most)
    const space = Math.max(fits.lastIndexOf(' '), fits.lastIndexOf('\n'))
    const end = space > fits.length / 2 ? space : fits.length
    parts.push(text.slice(0, end))
    text = text.slice(end === space ? end + 1 : end)
  }
  if (text !== '' || parts.length === 0) parts.push(text)
  return parts
}
