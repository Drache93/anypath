import fs from 'bare-fs'
import path from 'bare-path'
import process from 'bare-process'
import b4a from 'b4a'
import { keys } from 'anypath/keys'
import Lock from './lock.ts'
import Problem from './problem.ts'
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
}

export interface Config {
  // What this machine calls itself.
  name: string
  server: string
  token: string | null
  inbox: string
  people: Person[]
}

// Everything the command keeps, in one folder only its user can read: the
// machine's key, its settings and the people it's linked with, and how far
// `listen` has read. Read from disk each time, as `listen` stays running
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
    this._write('key', b4a.toString(secret, 'hex') + '\n')
    return secret
  }

  // Null before the first `link`.
  config(): Config | null {
    return this._json('config.json')
  }

  save(config: Config): void {
    this._write('config.json', JSON.stringify(config, null, 2) + '\n')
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

  forget(key: string): void {
    const config = this.config()!
    config.people = config.people.filter((p) => p.key !== key)
    this.save(config)
  }

  // How far `listen` has read, so it starts there next time.
  heard(): PrivateNtfyState | undefined {
    return this._json('heard.json') ?? undefined
  }

  saveHeard(state: PrivateNtfyState): void {
    this._write('heard.json', JSON.stringify(state))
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

  // Whole or not at all, even if the machine stops halfway.
  _write(name: string, text: string): void {
    const file = path.join(this.dir, name)
    const next = file + '.' + process.pid + '.new'
    const fd = fs.openSync(next, 'w', 0o600)
    try {
      fs.writeSync(fd, b4a.from(text))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(next, file)
  }
}
