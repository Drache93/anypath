import b4a from 'b4a'
import { inflateSync } from 'fflate/browser'

// Bitchat's packets, as its apps put them on a Bluetooth link: a fixed header,
// who sent it and to whom, what it holds, and a signature. Everything read
// here came from a stranger's radio: what isn't exactly a packet is null.

export const ANNOUNCE = 0x01
export const MESSAGE = 0x02
export const LEAVE = 0x03
export const HANDSHAKE = 0x10
export const ENCRYPTED = 0x11
export const FRAGMENT = 0x20
export const SYNC = 0x21
export const FILE = 0x22

const RECIPIENT = 0x01
const SIGNATURE = 0x02
const COMPRESSED = 0x04
const ROUTE = 0x08
const ANSWER = 0x10

export const HEADER = 14
export const ID = 8
const SIGNED = 64
const ALL = 'ffffffffffffffff'

// Most one packet may hold, by what it is: Bitchat's own limits.
const KB = 1024
const MEDIA = 1024 * KB + 128 * KB
const MOST: Record<number, number> = {
  [ANNOUNCE]: 4 * KB,
  [LEAVE]: 4 * KB,
  [HANDSHAKE]: 4 * KB,
  [FRAGMENT]: 1280,
  [SYNC]: 8 * KB,
  [ENCRYPTED]: MEDIA,
  [FILE]: MEDIA
}
const MOST_OTHER = 128 * KB

// Most a stranger's compressed bytes may grow by.
const RATIO = 1032
const RATIO_MEDIA = 32

export interface Packet {
  version: 1 | 2
  type: number
  // How many more times it may be passed on.
  ttl: number
  // When its sender says it was sent (ms).
  at: number
  // Who from and who to, in hex; null to everyone.
  from: string
  to: string | null
  // To everyone, written out as an address of its own, as Android does, rather
  // than left out. It's part of what's signed.
  all: boolean
  // The way it was told to go, on version 2.
  route: string[]
  payload: Uint8Array
  // The payload exactly as it came, compressed or not: what was signed, and
  // what's passed on.
  wire: Uint8Array
  compressed: boolean
  // Sent because we asked for what we'd missed.
  answer: boolean
  signature: Uint8Array | null
}

export function packet(
  type: number,
  from: string,
  payload: Uint8Array,
  opts: { to?: string | null; ttl?: number; at?: number } = {}
): Packet {
  return {
    version: payload.byteLength > 0xffff ? 2 : 1,
    type,
    ttl: opts.ttl ?? 7,
    at: opts.at ?? Date.now(),
    from,
    to: opts.to ?? null,
    all: false,
    route: [],
    payload,
    wire: payload,
    compressed: false,
    answer: false,
    signature: null
  }
}

export function most(type: number): number {
  return MOST[type] ?? MOST_OTHER
}

export function encode(p: Packet): Uint8Array {
  const wide = p.version === 2
  const routed = wide && p.route.length > 0
  const to = p.to ?? (p.all ? ALL : null)
  const size = p.wire.byteLength + (p.compressed ? (wide ? 4 : 2) : 0)
  const out = b4a.alloc(
    HEADER +
      (wide ? 2 : 0) +
      ID +
      (to === null ? 0 : ID) +
      (routed ? 1 + p.route.length * ID : 0) +
      size +
      (p.signature === null ? 0 : SIGNED)
  )
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  let flags = 0
  if (to !== null) flags |= RECIPIENT
  if (p.signature !== null) flags |= SIGNATURE
  if (p.compressed) flags |= COMPRESSED
  if (routed) flags |= ROUTE
  if (p.answer) flags |= ANSWER

  out[0] = p.version
  out[1] = p.type
  out[2] = p.ttl
  view.setUint32(3, Math.floor(p.at / 0x100000000))
  view.setUint32(7, p.at >>> 0)
  out[11] = flags
  let i = 12
  if (wide) {
    view.setUint32(i, size)
    i += 4
  } else {
    view.setUint16(i, size)
    i += 2
  }

  const put = (bytes: Uint8Array) => {
    out.set(bytes, i)
    i += bytes.byteLength
  }
  put(b4a.from(p.from, 'hex'))
  if (to !== null) put(b4a.from(to, 'hex'))
  if (routed) {
    out[i++] = p.route.length
    for (const hop of p.route) put(b4a.from(hop, 'hex'))
  }
  if (p.compressed) {
    if (wide) view.setUint32(i, p.payload.byteLength)
    else view.setUint16(i, p.payload.byteLength)
    i += wide ? 4 : 2
  }
  put(p.wire)
  if (p.signature !== null) put(p.signature)
  return out
}

// How long the packet starting here is, 0 if there isn't enough of it yet to
// tell, and -1 if it isn't one.
export function length(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0
  const version = bytes[0]
  if (version !== 1 && version !== 2) return -1
  const wide = version === 2
  const header = HEADER + (wide ? 2 : 0)
  if (bytes.byteLength < header) return 0

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const flags = bytes[11]
  const size = wide ? view.getUint32(12) : view.getUint16(12)
  if (size > most(bytes[1])) return -1

  let total = header + ID + size
  if (flags & RECIPIENT) total += ID
  if (wide && flags & ROUTE) {
    const at = header + ID + (flags & RECIPIENT ? ID : 0)
    if (bytes.byteLength <= at) return 0
    total += 1 + bytes[at] * ID
  }
  if (flags & SIGNATURE) total += SIGNED
  return total
}

export function decode(bytes: Uint8Array): Packet | null {
  return parse(bytes) ?? parse(unpad(bytes))
}

function parse(bytes: Uint8Array): Packet | null {
  if (bytes.byteLength === 0 || length(bytes) !== bytes.byteLength) return null

  const version = bytes[0] as 1 | 2
  const wide = version === 2
  const type = bytes[1]
  const flags = bytes[11]
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const at = view.getUint32(3) * 0x100000000 + view.getUint32(7)
  if (!Number.isSafeInteger(at)) return null

  let size = wide ? view.getUint32(12) : view.getUint16(12)
  let i = HEADER + (wide ? 2 : 0)
  const take = (n: number) => bytes.subarray(i, (i += n))

  const from = b4a.toString(take(ID), 'hex')
  const to = flags & RECIPIENT ? b4a.toString(take(ID), 'hex') : null
  const route: string[] = []
  if (wide && flags & ROUTE) {
    const hops = bytes[i++]
    for (let n = 0; n < hops; n++) route.push(b4a.toString(take(ID), 'hex'))
  }

  const compressed = (flags & COMPRESSED) !== 0
  let original = 0
  if (compressed) {
    const width = wide ? 4 : 2
    if (size < width) return null
    original = wide ? view.getUint32(i) : view.getUint16(i)
    i += width
    size -= width
  }
  const wire = b4a.from(take(size))
  const payload = compressed ? inflate(wire, original, type) : wire
  if (payload === null) return null

  return {
    version,
    type,
    ttl: bytes[2],
    at,
    from,
    to: to === ALL ? null : to,
    all: to === ALL,
    route,
    payload,
    wire,
    compressed,
    answer: (flags & ANSWER) !== 0,
    signature: flags & SIGNATURE ? b4a.from(take(SIGNED)) : null
  }
}

function inflate(wire: Uint8Array, size: number, type: number): Uint8Array | null {
  const ratio = type === FILE || type === ENCRYPTED ? RATIO_MEDIA : RATIO
  if (size === 0 || size > most(type) || size > wire.byteLength * ratio) return null
  // One byte more than it says, so one that says too little is seen; it never
  // writes past that.
  const room = new Uint8Array(size + 1)
  try {
    const out = inflateSync(wire, { out: room })
    return out.byteLength === size ? b4a.from(out) : null
  } catch {
    return null
  }
}

// Padding, PKCS#7: as many bytes as each of them says.
export function pad(bytes: Uint8Array, target: number): Uint8Array {
  const more = target - bytes.byteLength
  if (more <= 0 || more > 255) return bytes
  const out = b4a.alloc(target, more)
  out.set(bytes, 0)
  return out
}

function unpad(bytes: Uint8Array): Uint8Array {
  const more = bytes[bytes.byteLength - 1] ?? 0
  if (more === 0 || more >= bytes.byteLength) return bytes
  for (let i = bytes.byteLength - more; i < bytes.byteLength; i++) {
    if (bytes[i] !== more) return bytes
  }
  return bytes.subarray(0, bytes.byteLength - more)
}

const SIGNING_BLOCKS = [256, 512, 1024, 2048]

// How long what's signed is padded to: room is left for a tag, as Bitchat has
// always done.
export function signingBlock(size: number): number {
  return SIGNING_BLOCKS.find((block) => size + 16 <= block) ?? size
}

// How long an encrypted packet is padded to on the link, so its length says
// little about the message.
export function wireBlock(size: number): number {
  const block = Math.max(1, Math.ceil(size / 256)) * 256
  return block > 2048 ? size : block
}

// The bytes a packet's signature covers: itself, less what changes on the
// way. Two forms, ours first: iPhones on 2.0 and 2.1 padded some differently.
export function signed(p: Packet): Uint8Array[] {
  const bare = encode({ ...p, ttl: 0, answer: false, signature: null })
  const ours = pad(bare, signingBlock(bare.byteLength))
  const other = pad(bare, wireBlock(bare.byteLength))
  return ours.byteLength === other.byteLength ? [ours] : [ours, other]
}

// A packet as it goes on a link.
export function frame(p: Packet): Uint8Array {
  const bytes = encode(p)
  if (p.type !== HANDSHAKE && p.type !== ENCRYPTED) return bytes
  return pad(bytes, wireBlock(bytes.byteLength))
}
