import b4a from 'b4a'
import crypto from 'bare-crypto'
import type Machine from './machine.ts'
import type { Person } from './home.ts'

// A picture to an app over Nostr (ekho reads it, lib/machine-pictures.ts
// there): in parts, each app data of type `ekho/picture`, and so sealed for
// them and signed like a message. Nothing goes anywhere else.
export const TYPE = 'ekho/picture'
export const PART = 11 * 1024
export const PARTS = 32

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp'
}

// What a file is, by its ending, or null when it isn't a picture that goes.
export function pictureType(name: string): string | null {
  return TYPES[name.split('.').pop()!.toLowerCase()] ?? null
}

// The bodies of its parts, or null when it's too big for them.
export function parts(name: string, type: string, data: Uint8Array): string[] | null {
  const n = Math.ceil(data.byteLength / PART)
  if (n === 0 || n > PARTS) return null
  const id = b4a.toString(crypto.randomBytes(8), 'hex')
  const all: string[] = []
  for (let i = 0; i < n; i++) {
    const piece = data.subarray(i * PART, (i + 1) * PART)
    all.push(JSON.stringify({ id, i, n, type, name, data: b4a.toString(piece, 'base64') }))
  }
  return all
}

// Null once every part went, else why not, in words.
export async function sendPicture(
  machine: Machine,
  person: Person,
  name: string,
  data: Uint8Array
): Promise<string | null> {
  if (machine.over.carrier.name !== 'nostr') return 'pictures go only over Nostr relays'
  const type = pictureType(name)
  if (type === null) return 'it is not a JPEG, PNG or WebP picture'
  const bodies = parts(name.slice(-100), type, data)
  if (bodies === null) return 'it is bigger than ' + (PART * PARTS) / 1024 + ' KB'
  for (const body of bodies) {
    const failed = await machine.say(person, { text: '', data: { type: TYPE, body } })
    if (failed !== null) return failed
  }
  return null
}
