import StreamCarrier, { type Mode, type Swarm } from './stream.ts'
import type { Caps } from './types.ts'

const CAPS: Caps = {
  // A message is one protomux frame; anything bigger goes by replication.
  text: 64 * 1024,
  direct: true,
  broadcast: false,
  replicate: true,
  files: Infinity,
  reactions: null,
  replies: null,
  receipts: 'delivered',
  throughput: 1_000_000,
  range: 'internet',
  private: true,
  proves: 'key',
  data: false
}

// Peers over Hyperswarm: anyone online whose key we're connected to. It
// carries anything; reactions and replies wait for a message format of ours.
export default class HyperswarmCarrier extends StreamCarrier {
  constructor(swarm: Swarm, opts: { name?: string; modes?: Mode[] } = {}) {
    super(swarm, { name: opts.name ?? 'swarm', caps: CAPS, modes: opts.modes })
  }
}
