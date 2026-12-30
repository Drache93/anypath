import type EventEmitter from 'bare-events'
import type { Carrier, Outgoing } from 'anypath'
import type { InboxState } from './home.ts'

export interface OverOptions {
  now: () => number
  // Read the inbox too, from where `state` stopped, or from now.
  follow: boolean
  // Someone we don't know is about to write.
  linking: boolean
  // On Nostr: this relay and no other, whatever the machine is on.
  through?: string
  state?: InboxState
}

// What a machine is on: an ntfy server, or Nostr relays. Events: message
// (Incoming, with `at` as its writer signed it), update, reading
// (while it takes long), log (text).
export interface Over extends EventEmitter {
  carrier: Carrier
  // The server or relays, to name in an error.
  where: string
  // Connected everywhere it's going to be, and all that was missed is in.
  readonly ready: boolean
  // Whether a message can go out now.
  readonly sends: boolean
  // How far their clock is ahead of ours (ms), 0 if they don't say.
  skew(): Promise<number>
  // Whether a message to `key` fits in one.
  fits(key: string, text: string, beside?: Pick<Outgoing, 'choices' | 'source'>): boolean
  // Why a message failed, in words.
  why(reason: string): string
  // How far the inbox was read, to go on from.
  toJSON(): InboxState
  close(): void
}
