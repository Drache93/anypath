import StreamCarrier, { type Mode, type Swarm } from './stream.ts'
import type { Caps } from './types.ts'

export interface BleOptions {
  name?: string
  modes?: Mode[]
  // The pipe ble-swarm was given: l2cap, or gatt where l2cap fails.
  pipe?: 'l2cap' | 'gatt'
  // The largest thing worth replicating over it, so a file doesn't starve
  // the messages.
  maxReplicate?: number
}

// Bytes per second, guessed until measured between two phones: gatt is a
// framed stream over one characteristic, l2cap a real channel and several
// times faster.
const THROUGHPUT = { gatt: 2_000, l2cap: 20_000 }

// Peers over Bluetooth, through ble-swarm: whoever is in the room on the same
// topic. Messages and replication share each link.
export default class BleCarrier extends StreamCarrier {
  constructor(bt: Swarm, opts: BleOptions = {}) {
    const caps: Caps = {
      text: 4096,
      direct: true,
      broadcast: false,
      replicate: true,
      files: opts.maxReplicate ?? 1024 * 1024,
      reactions: null,
      replies: null,
      receipts: 'delivered',
      throughput: THROUGHPUT[opts.pipe ?? 'l2cap'],
      range: 'room',
      private: true,
      proves: 'key',
      data: false
    }
    super(bt, { name: opts.name ?? 'ble', caps, modes: opts.modes })
  }
}
