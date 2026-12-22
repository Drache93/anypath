import '#nostr-globals'
import * as pure from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import * as nip59 from 'nostr-tools/nip59'
import type { Event } from 'nostr-tools/pure'
import type { Data } from './types.ts'

const CHAT = 14
const SEAL = 13
const WRAP = 1059
// Application data inside a seal (NIP-78), for `Outgoing.data`.
export const DATA = 30078

// What was sealed, once opened: who signed it, when they say they wrote it
// (seconds), and its id, the same however often and whichever way it comes.
export interface Note {
  id: string
  from: string
  at: number
  text: string
  data?: Data
}

// A message only `to` can read, signed by `secret` (a NIP-59 seal around a
// NIP-17 message). It shows who sent it to anyone who sees it, so it travels
// inside something else: a wrap, or Web Push. `at` in seconds.
export function seal(
  secret: Uint8Array,
  to: string,
  out: { text: string; data?: Data },
  at: number
): Event {
  const event =
    out.data === undefined
      ? { kind: CHAT, content: out.text, tags: [['p', to]], created_at: at }
      : { kind: DATA, content: out.data.body, tags: [['d', out.data.type]], created_at: at }
  return nip59.createSeal(nip59.createRumor(event, secret), secret, to)
}

// A sealed message in a wrap signed by a key used once, so it can be posted
// where others look. A NIP-59 gift wrap without its `p` tag: whoever holds
// it learns neither end.
export function wrap(sealed: Event, to: string, at: number): Event {
  const once = pure.generateSecretKey()
  const content = nip44.encrypt(JSON.stringify(sealed), nip44.getConversationKey(once, to))
  return pure.finalizeEvent({ kind: WRAP, content, created_at: at, tags: [] }, once)
}

// A wrap's sealed message, or null if it isn't one for us. The seal itself
// isn't checked: `open` does that.
export function unwrap(secret: Uint8Array, event: unknown): unknown {
  if (!isEvent(event, WRAP) || !pure.verifyEvent(event)) return null
  return decrypt(secret, event)
}

// What's in a seal, or null unless it's for us, signed by the key it names
// and says the same author inside.
export function open(secret: Uint8Array, sealed: unknown): Note | null {
  if (!isEvent(sealed, SEAL) || !pure.verifyEvent(sealed)) return null
  const rumor: any = decrypt(secret, sealed)
  if (typeof rumor !== 'object' || rumor === null || rumor.pubkey !== sealed.pubkey) return null
  if (typeof rumor.content !== 'string' || !Number.isSafeInteger(rumor.created_at)) return null
  if (!Array.isArray(rumor.tags)) return null

  // Worked out from what it says, never taken from it.
  let id
  try {
    id = pure.getEventHash(rumor)
  } catch {
    return null
  }
  const note = { id, from: sealed.pubkey, at: rumor.created_at }
  if (rumor.kind === CHAT) return { ...note, text: rumor.content }
  const type = rumor.kind === DATA ? typeOf(rumor.tags) : null
  return type === null ? null : { ...note, text: '', data: { type, body: rumor.content } }
}

// The type application data goes by, its `d` tag. Tags may be anything.
export function typeOf(tags: unknown): string | null {
  if (!Array.isArray(tags)) return null
  const tag = tags.find((t) => Array.isArray(t) && t[0] === 'd')
  return typeof tag?.[1] === 'string' && tag[1] !== '' ? tag[1] : null
}

function decrypt(secret: Uint8Array, event: Event): unknown {
  try {
    return JSON.parse(nip44.decrypt(event.content, nip44.getConversationKey(secret, event.pubkey)))
  } catch {
    return null
  }
}

function isEvent(event: any, kind: number): event is Event {
  return (
    typeof event === 'object' &&
    event !== null &&
    event.kind === kind &&
    typeof event.pubkey === 'string' &&
    typeof event.content === 'string'
  )
}
