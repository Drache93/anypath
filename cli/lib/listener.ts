import EventEmitter from 'bare-events'
import { isAnswer, waiting } from './asking.ts'
import { APART } from './machine.ts'
import { run } from './run.ts'
import { matches } from './words.ts'
import type { Incoming } from 'anypath'
import type Home from './home.ts'
import type { Person } from './home.ts'
import type Machine from './machine.ts'
import type { Word } from './words.ts'

// A message older than this isn't run: nobody expects it any more.
const STALE = 5 * 60_000
// "I only know…" and the like, at most this often for each person.
const QUIET = 60_000

// Whether `listen` is running and has this word, going by the words it
// started with.
export function listensFor(home: Home, text: string): boolean {
  const lock = home.lock('listen')
  const words: string[] = lock.read() ?? []
  return words.some((word) => matches(word, text)) && lock.held()
}

// Runs what the people this machine is linked with ask for by word, one at a
// time, and answers with what it said.
//
// A message is noted as read before anything runs, so a machine that stops
// halfway never runs it again.
//
// Events: log (text).
export default class Listener extends EventEmitter {
  machine: Machine
  home: Home
  words: Word[]
  // Settles once everything so far is done.
  idle: Promise<void>

  // Since it last connected.
  _saved: boolean
  _told: Map<string, number>

  constructor(machine: Machine, words: Word[]) {
    super()
    this.machine = machine
    this.home = machine.home
    this.words = words
    this.idle = Promise.resolve()

    this._saved = false
    this._told = new Map()

    machine.on('message', (msg: any) => this._onmessage(msg))
    // From the first time it's connected, what comes while it's stopped is
    // read on the next start.
    machine.on('update', () => {
      if (machine.live && !this._saved) this._save()
      this._saved = machine.live
    })
  }

  _onmessage(msg: Incoming): void {
    const person = this.home.person(msg.from)
    // Not worth a write to disk, which anyone could cause then.
    if (person === null) return
    this._save()
    if (msg.data !== undefined) {
      if (this.home.moved(person, msg, this.machine.now())) {
        this.emit('log', person.name + ' said how to reach them')
      }
      return
    }
    this.idle = this.idle.then(() => this._handle(person, msg))
  }

  _save(): void {
    this.home.saveHeard(this.machine.over.toJSON())
  }

  async _handle(person: Person, msg: Incoming): Promise<void> {
    // Forgotten while it waited its turn.
    if (this.home.person(person.key) === null) return
    if (isAnswer(this.home, msg)) return

    const word = this.words.find((w) => matches(w.word, msg.text))
    if (word === undefined) {
      const choices = waiting(this.home, person.key)
      // Written to whoever uses `read`, not to us.
      if (choices.length === 0 && this.home.readTo() !== null) return
      const known = [...choices, ...this.words.map((w) => w.word)]
      return this._tell(person, 'I only know: ' + known.join(', '))
    }
    if (await this.machine.clockOff()) {
      this.emit('log', word.word + ' not run: the clock here is wrong')
      return this._tell(
        person,
        "I did nothing: my clock is wrong, so I can't tell how old that is."
      )
    }
    const age = this.machine.now() - msg.at!
    if (age > STALE) {
      this.emit('log', word.word + ' from ' + person.name + ' came too late, not run')
      const minutes = Math.round(age / 60_000)
      return this._tell(
        person,
        '"' +
          word.word +
          '" reached me ' +
          minutes +
          ' minutes late, so I did nothing. Send it again if you still want it.'
      )
    }

    if (age < -APART) {
      this.emit('log', word.word + ' from ' + person.name + ' is dated in the future, not run')
      return this._tell(person, 'I did nothing: my clock and yours are too far apart.')
    }

    const { code, output, why } = await run(word.run, word.timeout)
    const how =
      why === 'missing'
        ? "couldn't start"
        : why === 'timeout'
          ? 'stopped after ' + word.timeout / 1000 + ' s'
          : code === 0
            ? null
            : 'failed (' + (code ?? 'stopped') + ')'
    this.emit('log', word.word + ' for ' + person.name + ': ' + (how ?? 'done'))
    const said =
      how === null ? output || 'Done.' : word.word + ' ' + how + (output && '\n' + output)
    await this._reply(person, said)
  }

  // Said once a minute at most, however many messages it answers.
  async _tell(person: Person, text: string): Promise<void> {
    const now = this.machine.now()
    if (now - (this._told.get(person.key) ?? -Infinity) < QUIET) return
    this._told.set(person.key, now)
    await this._reply(person, text)
  }

  async _reply(person: Person, text: string): Promise<void> {
    const failed = await this.machine.send(person, this.machine.cut(person, text))
    if (failed !== null) this.emit('log', 'answer to ' + person.name + ' not sent: ' + failed)
  }
}
