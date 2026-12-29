import b4a from 'b4a'
import { decode, length } from './packet.ts'
import type { Packet } from './packet.ts'

// The packets in what a link hands over: usually one whole packet at a time,
// but an iPhone may send a longer one in several goes, or two at once.

const MOST = 64 * 1024
const IDLE = 5000

export class Reader {
  now: () => number
  _held: Uint8Array | null
  _last: number

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now
    this._held = null
    this._last = 0
  }

  read(bytes: Uint8Array): Packet[] {
    const now = this.now()
    const waited = this._held !== null && now - this._last > IDLE
    this._last = now

    // A packet by itself, padded or not, whatever was left of one before it.
    if (this._held === null || waited || length(bytes) > 0) {
      const whole = decode(bytes)
      if (whole !== null) {
        this._held = null
        return [whole]
      }
    }
    if (waited) this._held = null

    let rest = this._held === null ? bytes : b4a.concat([this._held, bytes])
    this._held = null
    const packets: Packet[] = []
    while (rest.byteLength > 0 && !padding(rest)) {
      const size = length(rest)
      if (size < 0 || size > MOST) break
      if (size === 0 || size > rest.byteLength) {
        this._held = b4a.from(rest)
        break
      }
      const found = decode(rest.subarray(0, size))
      if (found === null) break
      packets.push(found)
      rest = rest.subarray(size)
    }
    return packets
  }
}

function padding(bytes: Uint8Array): boolean {
  return bytes.byteLength < 256 && bytes.every((byte) => byte === bytes.byteLength)
}
