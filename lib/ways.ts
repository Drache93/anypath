import type { Subscription, Vapid } from './push.ts'
import type { Data } from './types.ts'

// How to reach one end over ntfy: a topic it follows, or a push endpoint
// that wakes it (its push app's, with the keys to push there).
export type NtfyWay = { topic: string } | { push: Subscription; vapid: Vapid }

// Or over Nostr: the relays it reads.
export type NostrWay = { relays: string[] }

export type Way = NtfyWay | NostrWay

// What one end shows the other to be added: its key, where it reads (a topic
// on ntfy, or Nostr relays) and what it calls itself. Safe to show, but anyone
// who has it can write to it.
export type Invite = { key: string; name: string } & ({ inbox: string } | NostrWay)

// An end telling the other how to reach it, sent sealed as data.
export interface Hello {
  name: string
  way: Way
  // The one relay they take pictures through, if they take any: `way` says
  // nothing of it, and without this none are to be sent.
  pictures?: string
}

const SCHEME = 'anypath://add?'
const HELLO = 'anypath/hello'
// Longer than any real URL, key or name.
const LONG = 500
// Relays one end may name.
export const MOST_RELAYS = 5

export function invite(made: Invite): string {
  const { key, name } = made
  const where =
    'relays' in made ? made.relays.map((url) => ['relay', url]) : [['inbox', made.inbox]]
  return (
    SCHEME +
    [['key', key], ...where, ['name', name]]
      .map(([k, v]) => k + '=' + encodeURIComponent(v))
      .join('&')
  )
}

// The other way, or null if it isn't one.
export function parseInvite(text: string): Invite | null {
  if (!text.startsWith(SCHEME) || text.length > LONG * 3) return null
  const parts = new Map<string, string>()
  const relays: string[] = []
  try {
    for (const part of text.slice(SCHEME.length).split('&')) {
      const i = part.indexOf('=')
      const value = decodeURIComponent(part.slice(i + 1))
      if (part.slice(0, i) === 'relay') relays.push(value)
      else parts.set(part.slice(0, i), value)
    }
  } catch {
    return null
  }
  const key = parts.get('key')
  const inbox = parts.get('inbox')
  const name = cleanName(parts.get('name') ?? '')
  if (key === undefined || !/^[0-9a-f]{64}$/.test(key)) return null
  // One or the other: never two ways to choose from.
  if (inbox === undefined) return areRelays(relays) ? { key, relays, name } : null
  return isUrl(inbox) && relays.length === 0 ? { key, inbox, name } : null
}

export function hello({ name, way, pictures }: Hello): Data {
  return { type: HELLO, body: JSON.stringify({ name, way, pictures }) }
}

// Null unless it's a hello with a way that can be used.
export function parseHello(data: Data): Hello | null {
  if (data.type !== HELLO) return null
  let body: any
  try {
    body = JSON.parse(data.body)
  } catch {
    return null
  }
  const way = parseWay(body?.way)
  if (way === null || typeof body.name !== 'string') return null
  const said = { name: cleanName(body.name), way }
  return areRelays([body.pictures]) ? { ...said, pictures: body.pictures } : said
}

// Only what's needed, checked, as it came from elsewhere.
function parseWay(way: any): Way | null {
  if (isUrl(way?.topic)) return { topic: way.topic }
  if (areRelays(way?.relays)) return { relays: [...way.relays] }
  const { push, vapid } = way ?? {}
  if (!isUrl(push?.endpoint)) return null
  // A P-256 public key is 65 bytes, a private one 32, an auth secret 16.
  if (!isKey(push.p256dh, 87) || !isKey(push.auth, 22)) return null
  if (!isKey(vapid?.publicKey, 87) || !isKey(vapid.privateKey, 43)) return null
  return {
    push: { endpoint: push.endpoint, p256dh: push.p256dh, auth: push.auth },
    vapid: { publicKey: vapid.publicKey, privateKey: vapid.privateKey }
  }
}

function areRelays(relays: unknown): relays is string[] {
  if (!Array.isArray(relays) || relays.length === 0 || relays.length > MOST_RELAYS) return false
  return relays.every((url) => isUrl(url, /^wss?:\/\/[^/]/))
}

function isUrl(url: unknown, start = /^https?:\/\/[^/]/): url is string {
  if (typeof url !== 'string' || url.length > LONG || !start.test(url)) return false
  try {
    new URL(url)
    return true
  } catch {
    return false
  }
}

function isKey(text: unknown, length: number): boolean {
  return typeof text === 'string' && text.length === length && /^[\w-]+$/.test(text)
}

// A name to show on one line: nothing that moves a terminal's cursor or turns
// the writing round.
export function cleanName(name: string): string {
  const shown = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '').trim()
  // By whole letters, so as not to leave half of one.
  return [...shown].slice(0, 40).join('').trim()
}
