import '#nostr-globals'
import * as pure from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import * as nip59 from 'nostr-tools/nip59'
import { choicesOf } from './choices.ts'
import { sourceOf } from './source.ts'
import type { Event } from 'nostr-tools/pure'
import type { Data } from './types.ts'

const CHAT = 14
const SEAL = 13
const WRAP = 1059
// Application data inside a seal (NIP-78), for `Outgoing.data`.
export const DATA = 30078
// The answers a question takes, as a tag of ours: chat clients pass it over.
const CHOICES = 'choices'
// What on the sender's end it's from, a tag of ours too.
const SOURCE = 'source'

// What was sealed, once opened: who signed it, when they say they wrote it
// (seconds), and its id, the same however often and whichever way it comes.
export interface Note {
  id: string
  from: string
  at: number
  text: string
  data?: Data
  answering?: string
  choices?: string[]
  source?: string
}

// What's said in a message: see `Outgoing` in lib/types.ts.
export interface Said {
  text: string
  data?: Data
  answering?: string
  choices?: string[]
  source?: string
}

// A message only `to` can read, signed by `secret` (a NIP-59 seal around a
// NIP-17 message). It shows who sent it to anyone who sees it, so it travels
// inside something else: a wrap, or Web Push. `at` in seconds.
export function seal(secret: Uint8Array, to: string, out: Said, at: number): Event {
  return nip59.createSeal(compose(secret, to, out, at), secret, to)
}

// The message before it's sealed (NIP-17's rumor). Its id is the one its
// reader gets, whichever way it reaches them. `at` is now if not given.
export function compose(secret: Uint8Array, to: string, out: Said, at?: number) {
  const dated = at === undefined ? {} : { created_at: at }
  const event =
    out.data === undefined
      ? { kind: CHAT, content: out.text, tags: tagsOf(to, out), ...dated }
      : { kind: DATA, content: out.data.body, tags: [['d', out.data.type]], ...dated }
  return nip59.createRumor(event, secret)
}

// What goes beside a message's text: who it's for, what it answers, as NIP-17
// says it (only an event's id will do), the answers it takes, and what it's from.
function tagsOf(to: string, { answering, choices, source }: Said): string[][] {
  const tags = [['p', to]]
  if (isId(answering)) tags.push(['e', answering])
  if (choicesOf(choices) !== null) tags.push([CHOICES, ...choices!])
  if (sourceOf(source) !== null) tags.push([SOURCE, source!])
  return tags
}

// The same read back. Tags may be anything.
export function besideOf(tags: unknown): Omit<Said, 'text' | 'data'> {
  if (!Array.isArray(tags)) return {}
  const answering = answeringOf(tags)
  const named = (name: string) => tags.find((t) => Array.isArray(t) && t[0] === name)
  const choices = choicesOf(named(CHOICES)?.slice(1))
  const source = sourceOf(named(SOURCE)?.[1])
  return {
    ...(answering === null ? {} : { answering }),
    ...(choices === null ? {} : { choices }),
    ...(source === null ? {} : { source })
  }
}

// The message it says it answers. Some clients name the whole thread too: the
// one marked as answered, else the last.
function answeringOf(tags: unknown[]): string | null {
  const named = tags.filter((t): t is any[] => Array.isArray(t) && t[0] === 'e' && isId(t[1]))
  const tag = named.find((t) => t[3] === 'reply') ?? named.at(-1)
  return tag === undefined ? null : tag[1]
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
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
  if (rumor.kind === CHAT) return { ...note, text: rumor.content, ...besideOf(rumor.tags) }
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
