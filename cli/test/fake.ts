import EventEmitter from 'bare-events'
import fs from 'bare-fs'
import os from 'bare-os'
import path from 'bare-path'
import { keys } from 'anypath/keys'
import PrivateNtfyCarrier from 'anypath/ntfy/private'
import { hello } from 'anypath/ways'
import FakeNtfy from '../../test/ntfy/fake-server.ts'
import Home from '../lib/home.ts'
import type { Net } from '../lib/types.ts'
import type { Terminal } from '../lib/link.ts'

export const SERVER = 'https://ntfy.example.org'

export async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

// Until `ready` says so, or a few seconds went by.
export async function until(ready: () => boolean) {
  for (let i = 0; i < 300 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
}

export class FakeNet extends EventEmitter implements Net {
  server: FakeNtfy

  constructor(server: FakeNtfy) {
    super()
    this.server = server
  }

  open(url: string) {
    return this.server.open(url)
  }

  publish(url: string, text: string) {
    return this.server.publish(url, text)
  }

  post(url: string, init: any): Promise<any> {
    return Promise.reject(new Error('no push here'))
  }
}

// Someone's phone, with an inbox topic of its own.
export class Phone {
  key: string
  inbox: string
  got: string[]
  carrier: PrivateNtfyCarrier

  constructor(server: FakeNtfy, machine: string, inbox: string, name = 'upphone') {
    const { secret, key } = keys()
    this.key = key
    this.inbox = SERVER + '/' + name
    this.got = []
    const net = new FakeNet(server)
    this.carrier = new PrivateNtfyCarrier(secret, net, net.post, {
      inbox: this.inbox,
      now: () => server.time * 1000,
      way: (key) => (key === machine ? { topic: inbox } : null)
    })
    this.carrier.on('message', (msg: any) => this.got.push(msg.text))
    this._machine = machine
  }

  _machine: string

  say(text: string, data?: any) {
    const peer = { channel: false, addresses: { 'ntfy-private': [this._machine] } }
    this.carrier.send(peer, { text, data })
  }

  hello(name = 'phone', topic = this.inbox) {
    this.say('', hello({ name, way: { topic } }))
  }
}

// A machine set up on a fake server, linked with a phone unless `alone`.
export async function setup(t: any, opts: { alone?: boolean } = {}) {
  const dir = path.join(os.tmpdir(), 'anypath-test-' + Math.random().toString(36).slice(2))
  t.teardown(() => fs.rmSync(dir, { recursive: true }))
  const server = new FakeNtfy(SERVER)
  const home = new Home(path.join(dir, 'home'))
  const inbox = SERVER + '/upmachine'
  home.save({ name: 'server', server: SERVER, token: null, inbox, people: [] })
  const { key } = keys(home.secret())
  const phone = new Phone(server, key, inbox)
  if (!opts.alone) home.keep({ key: phone.key, name: 'phone', way: { topic: phone.inbox }, at: 0 })
  await settle()
  const now = () => server.time * 1000
  return { dir, server, home, phone, key, inbox, net: new FakeNet(server), now }
}

// Answers questions from a list, and keeps what was printed.
export class FakeTerminal implements Terminal {
  answers: string[]
  asked: string[]
  printed: string

  constructor(answers: string[]) {
    this.answers = answers
    this.asked = []
    this.printed = ''
  }

  print(text: string) {
    this.printed += text + '\n'
  }

  question(text: string) {
    this.asked.push(text)
    return Promise.resolve(this.answers.shift() ?? '')
  }
}
