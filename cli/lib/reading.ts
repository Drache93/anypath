import { parse } from 'anypath/ntfy'
import { answered, mayAnswer } from './asking.ts'
import { listensFor } from './listener.ts'
import Machine from './machine.ts'
import Problem from './problem.ts'
import type { Incoming } from 'anypath'
import type Home from './home.ts'
import type { Heard, ReadState } from './home.ts'
import type { Net } from './types.ts'

// Nothing says when everything missed has come, so it has once nothing more
// did for this long. What's later than that is there for the next read.
const QUIET = 1000
// While waiting, how often to see if what's held can be printed.
const LOOK = 1000

export interface ReadOptions {
  // With nothing new, wait for the next message, for `timeout` ms if given.
  wait?: boolean
  timeout?: number
  quiet?: number
  now?: () => number
  // What went wrong meanwhile, to show.
  log?: (text: string) => void
}

// Hand `print` what the people this machine is linked with wrote since the
// last read, if anything, and say whether there was. Left out: answers to
// `ask`, and words `listen` is there to run. It keeps its own place, apart
// from theirs, and moves it only once `print` is done: stopped before that,
// the same messages come again rather than never.
export async function read(
  home: Home,
  net: Net,
  print: (messages: Heard[]) => void,
  opts: ReadOptions = {}
): Promise<boolean> {
  const lock = home.lock('read')
  if (!lock.take()) throw new Problem('Already reading.')
  const quiet = opts.quiet ?? QUIET
  const state = start(home)
  // From now on `listen` leaves to us what it has no word for.
  home.saveReadTo(state)
  const machine = new Machine(home, net, { now: opts.now, follow: true, state: state.inbox })
  machine.on('log', (text: any) => opts.log?.(text))
  const unread = new Unread(machine, state.held)
  try {
    await machine.open()
    await unread.settled(quiet)
    let left = opts.timeout ?? Infinity
    let messages = unread.sort()
    while (messages.length === 0 && opts.wait && left > 0) {
      const look = Math.min(LOOK, left)
      left -= look
      if (await unread.next(look)) await unread.settled(quiet)
      messages = unread.sort()
    }
    // All at once, so nothing can come between and be passed over.
    if (messages.length > 0) print(messages)
    home.saveReadTo({ inbox: machine.over.toJSON(), held: unread.held })
    return messages.length > 0
  } finally {
    machine.close()
    lock.release()
  }
}

// Where the last read stopped, or everything the server still has if there
// was none from this inbox.
function start(home: Home): ReadState {
  const config = home.config()!
  const saved = home.readTo()
  const held = saved?.held ?? []
  if ('relays' in config) {
    if (saved !== null && !('ntfy' in saved.inbox)) return saved
    return { inbox: { since: null, seen: [], taken: [] }, held }
  }
  const { origin, topic } = parse(config.inbox)
  if (saved !== null && 'ntfy' in saved.inbox) {
    if (saved.inbox.ntfy[origin]?.topics[topic] !== undefined) return saved
  }
  const ntfy = { [origin]: { since: 0, topics: { [topic]: 0 }, seen: [] } }
  return { inbox: { ntfy, seen: [] }, held }
}

// What came in and isn't printed yet.
class Unread {
  machine: Machine
  held: Heard[]

  _onheard: () => void

  constructor(machine: Machine, held: Heard[]) {
    this.machine = machine
    this.held = held

    this._onheard = () => {}

    machine.on('message', (msg: any) => this._hear(msg))
  }

  // Once nothing has come for `quiet` ms.
  async settled(quiet: number): Promise<void> {
    while (await this.next(quiet));
  }

  // Whether something came, within `timeout` ms.
  async next(timeout: number): Promise<boolean> {
    let timer
    const some = await new Promise<boolean>((resolve) => {
      this._onheard = () => resolve(true)
      timer = setTimeout(() => resolve(false), timeout)
    })
    clearTimeout(timer)
    return some
  }

  // Take out what's to be printed. What may answer a question still waiting
  // stays; what did, or what `listen` runs, goes.
  sort(): Heard[] {
    const { home } = this.machine
    const print: Heard[] = []
    const held: Heard[] = []
    for (const msg of this.held) {
      // Forgotten since.
      if (home.person(msg.key) === null) continue
      if (listensFor(home, msg.text)) continue
      // In this order, as the question may end between the two.
      if (mayAnswer(home, msg.key, msg.text)) held.push(msg)
      else if (!answered(home, msg.id)) print.push(msg)
    }
    this.held = held
    return print
  }

  _hear(msg: Incoming): void {
    const { home, now } = this.machine
    const person = home.person(msg.from)
    if (person === null) return
    if (msg.data !== undefined) {
      home.moved(person, msg, now())
      return
    }
    const at = Math.min(msg.at!, now())
    this.held.push({ id: msg.id!, key: person.key, from: person.name, text: msg.text, at })
    this._onheard()
  }
}

// A message as a line to print, with the rest of a longer one under it, set
// in so that it can't pass for another.
export function line({ from, text, at }: Pick<Heard, 'from' | 'text' | 'at'>): string {
  return new Date(at).toISOString() + ' ' + from + ': ' + text.trim().replace(/\r\n|\r|\n/g, '\n  ')
}
