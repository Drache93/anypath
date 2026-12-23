import { parse } from 'anypath/ntfy'
import { isAnswer } from './asking.ts'
import Machine from './machine.ts'
import Problem from './problem.ts'
import { matches } from './words.ts'
import type { Incoming } from 'anypath'
import type { PrivateNtfyState } from 'anypath/ntfy/private'
import type Home from './home.ts'
import type { Net } from './types.ts'

// How far back the first read looks: longer than servers keep messages, unless
// set up otherwise.
const FIRST = 24 * 60 * 60
// Nothing says when everything missed has come, so it has once nothing more
// did for this long. What's later than that is there for the next read.
const QUIET = 1000

// A message to print.
export interface Read {
  // What they were linked by.
  from: string
  text: string
  // When they wrote it, by their clock, but never later than now (ms).
  at: number
}

export interface ReadOptions {
  // With nothing new, wait for the next message, for `timeout` ms if given.
  wait?: boolean
  timeout?: number
  quiet?: number
  now?: () => number
}

// Hand `print` what the people this machine is linked with wrote since the
// last read, if anything, and say whether there was. Left out: answers to
// `ask`, and the words `listen` runs. It keeps its own place, apart from
// theirs, and moves it only once `print` is done: stopped before that, the
// same messages come again rather than never.
export async function read(
  home: Home,
  net: Net,
  print: (messages: Read[]) => void,
  opts: ReadOptions = {}
): Promise<boolean> {
  const lock = home.lock('read')
  if (!lock.take()) throw new Problem('Already reading.')
  const now = opts.now ?? Date.now
  const state = start(home, now())
  // From now on others leave to us what isn't theirs.
  home.saveRead(state)
  const machine = new Machine(home, net, { now, follow: true, state })
  const unread = new Unread(machine)
  try {
    await machine.open()
    await unread.settled(opts.quiet ?? QUIET)
    if (unread.messages.length === 0 && opts.wait) {
      await unread.next(opts.timeout)
      await unread.settled(opts.quiet ?? QUIET)
    }
    // All at once, so nothing can come between and be passed over.
    const { messages } = unread
    if (messages.length > 0) print(messages)
    home.saveRead(machine.carrier.toJSON())
    return messages.length > 0
  } finally {
    machine.close()
    lock.release()
  }
}

// Where the last read stopped, or a day ago if there was none from this inbox.
function start(home: Home, now: number): PrivateNtfyState {
  const { origin, topic } = parse(home.config()!.inbox)
  const saved = home.read()
  if (saved?.ntfy[origin]?.topics[topic] !== undefined) return saved
  const since = Math.floor(now / 1000) - FIRST
  return { ntfy: { [origin]: { since, topics: { [topic]: since }, seen: [] } }, seen: [] }
}

// What came in for whoever reads, so far.
class Unread {
  machine: Machine
  messages: Read[]

  _onread: () => void

  constructor(machine: Machine) {
    this.machine = machine
    this.messages = []

    this._onread = () => {}

    machine.on('message', (msg: any) => this._hear(msg))
  }

  // Once nothing has come for `quiet` ms.
  async settled(quiet: number): Promise<void> {
    let before
    do {
      before = this.messages.length
      await new Promise((resolve) => setTimeout(resolve, quiet))
    } while (this.messages.length > before)
  }

  // Once something has come, or after `timeout` ms.
  async next(timeout?: number): Promise<void> {
    let timer
    await new Promise<void>((resolve) => {
      this._onread = resolve
      if (timeout !== undefined) timer = setTimeout(resolve, timeout)
    })
    clearTimeout(timer)
  }

  _hear(msg: Incoming): void {
    const { home } = this.machine
    const person = home.person(msg.from)
    if (person === null) return
    if (msg.data !== undefined) {
      home.moved(person, msg, this.machine.now())
      return
    }
    if (isAnswer(home, msg)) return
    if (Object.keys(home.words() ?? {}).some((word) => matches(word, msg.text))) return
    const at = Math.min(msg.at!, this.machine.now())
    this.messages.push({ from: person.name, text: msg.text, at })
    this._onread()
  }
}

// A message as a line to print, with the rest of a longer one under it, set
// in so that it can't pass for another.
export function line({ from, text, at }: Read): string {
  return new Date(at).toISOString() + ' ' + from + ': ' + text.trim().replace(/\r\n|\r|\n/g, '\n  ')
}
