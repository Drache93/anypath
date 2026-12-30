import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import { keys } from 'anypath/keys'
import { parseHello } from 'anypath/ways'
import Lock from './lock.ts'
import Problem from './problem.ts'
import write from './write.ts'
import type { Incoming } from 'anypath'
import type { NostrState } from 'anypath/nostr'
import type { PrivateNtfyState } from 'anypath/ntfy/private'
import type { Way } from 'anypath/ways'

// Someone this machine was linked with.
export interface Person {
  key: string
  name: string
  way: Way
  // When they signed the message that gave `way` (ms): only a newer one
  // replaces it.
  at: number
  // The one relay they take pictures through, or null for no pictures, and when
  // they signed that. Its own date, by their clock alone: `at` may have moved
  // on past a hello that a version without pictures took, or be cut to ours.
  pictures?: { relay: string | null; at: number }
}

// Someone's message, as `read` keeps it.
export interface Heard {
  id: string
  key: string
  // What they were linked by.
  from: string
  text: string
  // When they wrote it, by their clock, but never later than it came (ms).
  at: number
}

// On Nostr, with the ids of messages taken from people we're linked with, oldest
// first: one may come again in another wrap, when a phone sends it again.
export interface NostrInbox extends NostrState {
  taken: string[]
}

// How far the inbox was read, on whichever of the two this machine is.
export type InboxState = PrivateNtfyState | NostrInbox

export interface ReadState {
  inbox: InboxState
  // Not printed yet: they may answer a question that's still waiting.
  held: Heard[]
}

interface Base {
  // What this machine calls itself.
  name: string
  people: Person[]
}

export interface NtfyConfig extends Base {
  server: string
  token: string | null
  inbox: string
}

export interface NostrConfig extends Base {
  relays: string[]
}

export type Config = NtfyConfig | NostrConfig

// Everything the command keeps, in one folder, readable only by its user: the
// machine's key, its settings and the people it's linked with, and how far
// `listen` and `read` have read. Read from disk each time, as `listen` stays running
// while `link` adds someone.
export default class Home {
  dir: string

  constructor(dir: string) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  // The machine's secret key, made the first time.
  secret(): Uint8Array {
    const saved = this._read('key')
    if (saved !== null) return b4a.from(saved.trim(), 'hex')
    const { secret } = keys()
    write(path.join(this.dir, 'key'), b4a.toString(secret, 'hex') + '\n')
    return secret
  }

  // Null before the first `link`.
  config(): Config | null {
    return this._json('config.json')
  }

  save(config: Config): void {
    write(path.join(this.dir, 'config.json'), JSON.stringify(config, null, 2) + '\n')
  }

  person(key: string): Person | null {
    return this.config()?.people.find((p) => p.key === key) ?? null
  }

  // Add someone, or replace what's known of them.
  keep(person: Person): void {
    const config = this.config()!
    config.people = config.people.filter((p) => p.key !== person.key)
    config.people.push(person)
    this.save(config)
  }

  // Whether a message says where to write to someone from now on, or whether they
  // take pictures: each is kept if it's newer than what's known.
  moved(person: Person, msg: Incoming, now: number): boolean {
    const hello = parseHello(msg.data!)
    if (hello === null || !this.reaches(hello.way)) return false
    const at = msg.at!
    const moved = at > person.at
    const asked = at > (person.pictures?.at ?? -Infinity)
    if (!moved && !asked) return false
    // Under the name they were linked by, so nobody takes another's.
    this.keep({
      ...person,
      ...(moved ? { way: hello.way, at: Math.min(at, now) } : {}),
      ...(asked ? { pictures: { relay: hello.pictures ?? null, at } } : {})
    })
    return true
  }

  // Whether a way is one this machine can write to: over ntfy or Nostr as it
  // is itself, and on Nostr by a relay it's on.
  reaches(way: Way): boolean {
    const config = this.config()!
    if (!('relays' in config)) return !('relays' in way)
    return 'relays' in way && way.relays.some((url) => config.relays.includes(url))
  }

  forget(key: string): void {
    const config = this.config()!
    config.people = config.people.filter((p) => p.key !== key)
    this.save(config)
  }

  // How far `listen` has read, so it starts there next time.
  heard(): InboxState | undefined {
    return this._json('heard.json') ?? undefined
  }

  saveHeard(state: InboxState): void {
    write(path.join(this.dir, 'heard.json'), JSON.stringify(state))
  }

  // Where `read` stopped, or null if it never ran: from then on whoever
  // reads sees what `listen` has no word for.
  readTo(): ReadState | null {
    return this._json('read.json')
  }

  saveReadTo(state: ReadState): void {
    write(path.join(this.dir, 'read.json'), JSON.stringify(state))
  }

  // How far `picture` has read, for whether pictures are wanted: from the
  // start the first time, as they may have said so long before.
  looked(): InboxState {
    return this._json('looked.json') ?? { since: null, seen: [], taken: [] }
  }

  saveLooked(state: InboxState): void {
    write(path.join(this.dir, 'looked.json'), JSON.stringify(state))
  }

  // The words `listen` answers to, as written by hand.
  words(): unknown {
    return this._json('commands.json')
  }

  lock(name: string): Lock {
    return new Lock(path.join(this.dir, name + '.lock'))
  }

  _json(name: string): any {
    const text = this._read(name)
    if (text === null) return null
    try {
      return JSON.parse(text)
    } catch (err: any) {
      throw new Problem(path.join(this.dir, name) + ' is not valid JSON: ' + err.message)
    }
  }

  _read(name: string): string | null {
    try {
      return fs.readFileSync(path.join(this.dir, name), 'utf8') as string
    } catch (err: any) {
      if (err.code === 'ENOENT') return null
      throw new Problem("Can't read " + path.join(this.dir, name) + ': ' + err.message)
    }
  }
}
