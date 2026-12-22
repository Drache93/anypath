import EventEmitter from 'bare-events'
import type {
  Caps,
  CarrierState,
  Heard,
  Outgoing,
  Peer,
  Radio,
  RadioAck,
  RadioMessage,
  Reach,
  Seen,
  Sent
} from './types.ts'

// A Meshtastic text message: the 233-byte payload less what the radio adds,
// kept a little under.
const TEXT = 200

const CAPS: Caps = {
  text: TEXT,
  direct: true,
  broadcast: true,
  replicate: false,
  files: TEXT,
  reactions: 'native',
  replies: 'native',
  receipts: 'delivered',
  // LongFast moves about 1 kbit/s, shared by every radio in range.
  throughput: 100,
  range: 'radio',
  private: false,
  // A direct message encrypted to this radio proves its sender, but the
  // radio doesn't say which were yet; channel messages prove nothing.
  proves: null,
  data: false
}

interface Signal {
  snr: number
  rssi: number
  hops: number
}

// LoRa through a Meshtastic radio. A peer's addresses are node IDs
// ('!e2f4a910'), or a radio channel index for a channel.
//
// It reaches someone only while the mesh is alive (any node heard in the
// window) and the radio knows their node: heard this session, or in its node
// list. A channel needs a radio channel paired with it.
//
// Direct messages go `sending -> delivered | failed`, channel messages
// `sending -> relayed | failed`: the radio counts another radio repeating it
// as the ack, which says nothing about who read it.
//
// Events: update, sent (Sent).
export default class LoraCarrier extends EventEmitter {
  name: string
  caps: Caps
  heard: Heard
  radio: Radio | null

  _pending: Map<number, { sent: Sent; channel: boolean }>
  _signal: Map<string, Signal>
  _unradio: (() => void) | null

  constructor(heard: Heard, opts: { name?: string } = {}) {
    super()

    this.name = opts.name ?? 'lora'
    this.caps = CAPS
    this.heard = heard
    this.radio = null

    this._pending = new Map()
    this._signal = new Map()
    this._unradio = null
  }

  get state(): CarrierState {
    return this.radio === null ? 'off' : 'on'
  }

  // Use a connected radio. A previous one, after a reconnect, is let go.
  attach(radio: Radio): void {
    if (this._unradio !== null) this._unradio()

    const onmessage = (data: unknown) => {
      const m = data as RadioMessage
      this._signal.set(m.from, { snr: m.snr, rssi: m.rssi, hops: m.hops })
      this.emit('update')
    }
    const onack = (a: unknown) => this._onack(a as RadioAck)
    const onclose = () => this.detach()

    radio.on('message', onmessage)
    radio.on('ack', onack)
    radio.on('close', onclose)

    this.radio = radio
    this._unradio = () => {
      radio.off('message', onmessage)
      radio.off('ack', onack)
      radio.off('close', onclose)
    }
    this.emit('update')
  }

  detach(): void {
    if (this._unradio === null) return
    this._unradio()
    this._unradio = null
    this.radio = null
    this.emit('update')
  }

  live(): boolean {
    return this.radio !== null && this.heard.any()
  }

  reaches(peer: Peer): Reach {
    if (!this.live()) return 'no'
    const addresses = peer.addresses[this.name] ?? []
    if (peer.channel) return addresses.length > 0 ? 'now' : 'no'
    const node = this.best(addresses)
    return node !== null && this.knows(node) ? 'now' : 'no'
  }

  // The node to send to: the one heard most recently.
  best(nodes: string[]): string | null {
    let best: string | null = null
    for (const node of nodes) {
      if (best === null || this.heard.since(node) < this.heard.since(best)) best = node
    }
    return best
  }

  // Whether the radio can address a node: heard this session, or named in
  // its node list.
  knows(node: string): boolean {
    if (this.heard.since(node) !== Infinity) return true
    return (this.radio?.nodes?.get(nodeNum(node))?.user ?? null) !== null
  }

  send(peer: Peer, out: Outgoing): Sent {
    const sent: Sent = {
      id: 0,
      via: this.name,
      state: 'sending',
      reason: null,
      address: null,
      as: 'native',
      next: []
    }
    const addresses = peer.addresses[this.name] ?? []
    const { answers } = out
    const reply =
      answers === undefined ? {} : { reply: { id: answers.id, emoji: answers.reaction === true } }

    if (this.radio === null) return fail(sent, 'RADIO_OFFLINE')

    if (peer.channel) {
      if (addresses.length === 0) return fail(sent, 'NO_RADIO_CHANNEL')
      const index = Number(addresses[0])
      sent.id = randomId()
      sent.address = 'channel ' + index
      this._pending.set(sent.id, { sent, channel: true })
      this.radio.send(out.text, { id: sent.id, channel: index, ...reply })
      return sent
    }

    // It can't reach a node it has never heard of, so this fails now,
    // leaving the choice of another carrier, rather than after its retries.
    const node = this.best(addresses)
    if (node === null || !this.knows(node)) return fail(sent, 'NO_NODE')

    sent.id = randomId()
    sent.address = node
    this._pending.set(sent.id, { sent, channel: false })
    this.radio.send(out.text, { to: nodeNum(node), id: sent.id, ...reply })
    return sent
  }

  // Nodes heard, and those in the radio's node list never heard.
  peers(): Seen[] {
    const live = this.live()
    const seen = new Map<string, Seen>()

    for (const node of Object.keys(this.heard.toJSON())) {
      seen.set(node, this._seen(node, live))
    }
    for (const [num, entry] of this.radio?.nodes ?? []) {
      const node = '!' + num.toString(16).padStart(8, '0')
      if (!seen.has(node) && entry.user !== null) seen.set(node, this._seen(node, live))
    }

    return [...seen.values()]
  }

  _seen(node: string, live: boolean): Seen {
    const user = (this.radio?.nodes?.get(nodeNum(node))?.user ?? null) as {
      longName: string | null
      shortName: string | null
    } | null
    return {
      carrier: this.name,
      address: node,
      name: user?.longName ?? user?.shortName ?? null,
      since: this.heard.since(node),
      reach: live ? 'now' : 'no',
      detail: { ...this._signal.get(node), shortName: user?.shortName ?? null }
    }
  }

  _onack({ id, delivered, reason }: RadioAck): void {
    const pending = this._pending.get(id)
    if (pending === undefined) return

    this._pending.delete(id)
    const { sent, channel } = pending
    sent.state = delivered ? (channel ? 'relayed' : 'delivered') : 'failed'
    sent.reason = delivered ? null : reason
    this.emit('sent', sent)
  }
}

function fail(sent: Sent, reason: string): Sent {
  sent.state = 'failed'
  sent.reason = reason
  return sent
}

// Same as bare-meshtastic: 32 bits, never zero. Used to match acks, not a
// secret.
function randomId(): number {
  return (Math.random() * 0x100000000) >>> 0 || 1
}

function nodeNum(id: string): number {
  return parseInt(id.slice(1), 16)
}
