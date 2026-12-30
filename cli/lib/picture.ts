import b4a from 'b4a'
import crypto from 'bare-crypto'
import Machine from './machine.ts'
import type Home from './home.ts'
import type { Person } from './home.ts'
import type { Net } from './types.ts'

// A picture to an app over Nostr (ekho reads it, lib/machine-pictures.ts
// there): in parts, each app data of type `ekho/picture`, and so sealed for
// them and signed like a message. Nothing is uploaded anywhere else.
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

// Null once every part went, else why not, in words. They go only if whoever
// they're for turned pictures on for this machine, and only through the relay
// they picked for them, even if the machine is on others.
export async function sendPicture(
  home: Home,
  net: Net,
  to: Person,
  name: string,
  data: Uint8Array,
  opts: { now?: () => number } = {}
): Promise<string | null> {
  if (!('relays' in home.config()!)) return 'pictures go only over Nostr relays'
  const type = pictureType(name)
  if (type === null) return 'it is not a JPEG, PNG or WebP picture'
  const bodies = parts(name.slice(-100), type, data)
  if (bodies === null) return 'it is bigger than ' + (PART * PARTS) / 1024 + ' KB'

  await look(home, net, opts)
  const person = home.person(to.key)
  const through = person?.pictures?.relay ?? null
  if (through === null) {
    return to.name + " hasn't turned on pictures from this machine. In ekho: its page, Pictures"
  }
  const machine = new Machine(home, net, { ...opts, through })
  try {
    for (const body of bodies) {
      const failed = await machine.say(person!, { text: '', data: { type: TYPE, body } })
      if (failed !== null) return failed
    }
    return null
  } finally {
    machine.close()
  }
}

// Read what they said since last time, as nothing else may be running that
// does: they may have turned pictures on, or off.
async function look(home: Home, net: Net, opts: { now?: () => number }): Promise<void> {
  const machine = new Machine(home, net, { ...opts, follow: true, state: home.looked() })
  machine.on('message', (msg: any) => {
    const person = home.person(msg.from)
    if (person !== null && msg.data !== undefined) home.moved(person, msg, machine.now())
  })
  try {
    await machine.open()
    home.saveLooked(machine.over.toJSON())
  } finally {
    machine.close()
  }
}
