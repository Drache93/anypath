import EventEmitter from 'bare-events'
import b4a from 'b4a'
import BitchatCarrier from '../../lib/bitchat.ts'
import type { BitchatState } from '../../lib/bitchat.ts'
import type { Incoming, Sent } from '../../lib/types.ts'
import { idOf, keys, sign } from '../../lib/bitchat/keys.ts'
import { ANNOUNCE, decode, encode, packet } from '../../lib/bitchat/packet.ts'
import type { Packet } from '../../lib/bitchat/packet.ts'
import { encodeAnnouncement } from '../../lib/bitchat/payloads.ts'
import { clock } from '../fake.ts'

// One end of a Bluetooth connection: what's sent on it comes out of the
// other, a moment later, unless it's cut or lost.
export class End extends EventEmitter {
  max: number
  other: End | null
  lose: (bytes: Uint8Array) => boolean
  sent: Uint8Array[]

  constructor(max: number) {
    super()
    this.max = max
    this.other = null
    this.lose = () => false
    this.sent = []
  }

  async send(bytes: Uint8Array): Promise<void> {
    if (this.other === null) throw new Error('Closed')
    if (bytes.byteLength > this.max) throw new Error('Too long for the link')
    this.sent.push(bytes)
    await null
    if (!this.lose(bytes)) this.other?.emit('data', b4a.from(bytes))
  }

  close(): void {
    const { other } = this
    this.other = null
    this.emit('close')
    if (other !== null) other.close()
  }
}

export function link(max = 509): [End, End] {
  const a = new End(max)
  const b = new End(max)
  a.other = b
  b.other = a
  return [a, b]
}

export interface Phone {
  carrier: BitchatCarrier
  messages: Incoming[]
  sent: Sent[]
  routes: { from: string; nostr: string | null; signed: boolean }[]
}

// Several phones and the air between them, on one clock.
export class Air {
  clock: { now: () => number; tick: (ms: number) => void }
  phones: Phone[]

  constructor() {
    this.clock = clock(1_800_000_000_000)
    this.phones = []
  }

  phone(byte: number, nick: string, opts: { state?: BitchatState; each?: number } = {}): Phone {
    const carrier = new BitchatCarrier(b4a.alloc(32, byte), {
      nick,
      now: this.clock.now,
      after: (_ms, then) => {
        const timer = setTimeout(then, 0)
        return () => clearTimeout(timer)
      },
      ...opts
    })
    const phone: Phone = { carrier, messages: [], sent: [], routes: [] }
    carrier.on('message', (m: any) => phone.messages.push(m))
    carrier.on('sent', (s: any) => phone.sent.push({ ...s }))
    carrier.on('route', (r: any) => phone.routes.push(r))
    carrier.start()
    this.phones.push(phone)
    return phone
  }

  // In range of each other.
  async meet(a: Phone, b: Phone, max = 509): Promise<[End, End]> {
    const ends = link(max)
    a.carrier.add(ends[0])
    b.carrier.add(ends[1])
    await this.settle()
    return ends
  }

  async settle(turns = 40): Promise<void> {
    for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  // Time going by, a second at a time.
  async wait(seconds: number): Promise<void> {
    for (let i = 0; i < seconds; i++) {
      this.clock.tick(1000)
      for (const { carrier } of this.phones) carrier.tick()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await this.settle()
  }
}

// A stranger's radio, sending whatever it likes.
export function stranger(air: Air, phone: Phone) {
  const [end, theirs] = link()
  phone.carrier.add(theirs)
  const who = keys(b4a.alloc(32, 99))
  const id = idOf(who.noise.publicKey)
  const say = async (p: Packet) => {
    await end.send(encode(p))
    await air.settle()
  }
  const hello = (opts: { at?: number; as?: Phone; sign?: Uint8Array; name?: string } = {}) => {
    const noise =
      opts.as === undefined ? who.noise.publicKey : b4a.from(opts.as.carrier.address, 'hex')
    const payload = encodeAnnouncement({
      name: opts.name ?? 'eve',
      noise,
      sign: who.sign.publicKey,
      near: [],
      can: null
    })
    const at = opts.at ?? air.clock.now()
    return sign(packet(ANNOUNCE, idOf(noise), payload, { at }), who.sign.secret)
  }
  const got: Packet[] = []
  end.on('data', (bytes: any) => got.push(decode(bytes)!))
  const signed = (p: Packet) => sign(p, who.sign.secret)
  return { end, who, id, say, hello, sign: signed, got: () => got }
}
