import { withChoices } from 'anypath/choices'
import { APART } from './machine.ts'
import Problem from './problem.ts'
import { matches, tidy } from './words.ts'
import type { Incoming } from 'anypath'
import type Home from './home.ts'
import type { Person } from './home.ts'
import type Lock from './lock.ts'
import type Machine from './machine.ts'

// What's in the lock file: the question waiting now, so `listen` leaves its
// answer alone, and the last answers, in case `listen` sees one only after.
interface Question {
  to: string
  choices: string[]
  answers: string[]
}

const NAME = 'ask'
// Answers remembered: more than anyone gives while a server still has the
// first, so an old one never passes for something new.
const KEEP = 1000

// Ask someone and wait for their answer: the choice they picked, or what
// they wrote if there are none. Null if none came in `timeout` ms. One
// question at a time on a machine, or nobody could tell whose answer it is.
export async function ask(
  machine: Machine,
  person: Person,
  text: string,
  opts: { choices?: string[]; timeout: number }
): Promise<string | null> {
  const { home } = machine
  const choices = opts.choices ?? []
  // Answered too late, such a word would run what `listen` has for it.
  const words = Object.keys(home.words() ?? {})
  const both = choices.find((choice) => words.some((word) => matches(word, choice)))
  if (both !== undefined) {
    throw new Problem('"' + both + '" is a word in commands.json, so it can\'t be a choice too.')
  }
  const lock = home.lock(NAME)
  await lock.wait()
  try {
    await machine.open()
    if (await machine.clockOff()) {
      throw new Problem(
        "This machine's clock is wrong, so it can't tell a new answer from an old one."
      )
    }
    const answers = (lock.read()?.answers ?? []).slice(1 - KEEP)
    lock.write({ to: person.key, choices, answers })

    const answer = new Answer(machine, person, choices, answers)
    // The choices go beside the text too, for a phone to show as buttons.
    const question = choices.length === 0 ? { text } : { text: withChoices(text, choices), choices }
    const { id, failed } = await machine.say(person, question)
    if (failed !== null) {
      answer.stop()
      throw new Problem('Not sent: ' + failed)
    }

    const got = await answer.wait(id!, opts.timeout)
    if (got === null) {
      // Naming the question, so a phone can take its buttons away.
      const late = 'Too late to answer now: ' + text.slice(0, 200)
      await machine.say(person, { text: late, answering: id! })
      return null
    }
    lock.write({ to: person.key, choices, answers: [...answers, got.id] })
    return got.text
  } finally {
    lock.release()
  }
}

// Whether a message is for a question waiting now, or already answered one.
export function isAnswer(home: Home, msg: Incoming): boolean {
  return mayAnswer(home, msg.from, msg.text) || answered(home, msg.id!)
}

// Whether a question is waiting now that this could answer. Once it isn't,
// `answered` says if it did.
export function mayAnswer(home: Home, from: string, text: string): boolean {
  const lock: Lock = home.lock(NAME)
  const question: Question | null = lock.read()
  if (question === null || from !== question.to || !lock.held()) return false
  return question.choices.length === 0 || pick(question.choices, text) !== null
}

// Whether a message, by its id, was the answer to a question.
export function answered(home: Home, id: string): boolean {
  const question: Question | null = home.lock(NAME).read()
  return question !== null && question.answers.includes(id)
}

// The choices of the question waiting now for `key`, if there's one.
export function waiting(home: Home, key: string): string[] {
  const lock = home.lock(NAME)
  const question: Question | null = lock.read()
  return question !== null && question.to === key && lock.held() ? question.choices : []
}

interface Given {
  id: string
  text: string
}

// Watches for the answer to one question, from before it's sent.
class Answer {
  machine: Machine
  person: Person
  choices: string[]
  // Ids of answers to earlier questions, which a server might send again.
  used: string[]
  // The question's id, and those of what's said about it since: an answer that
  // names any other message is to that one.
  ids: Set<string>

  // When the question had gone out (ms): null until then.
  _asked: number | null
  _early: any[]
  _onmessage: (msg: any) => void
  _give: (given: Given | null) => void

  constructor(machine: Machine, person: Person, choices: string[], used: string[]) {
    this.machine = machine
    this.person = person
    this.choices = choices
    this.used = used
    this.ids = new Set()

    this._asked = null
    this._early = []
    this._onmessage = (msg) => this._hear(msg)
    this._give = () => {}

    machine.on('message', this._onmessage)
  }

  // Once the question has gone out: the answer, or null after `timeout` ms.
  async wait(id: string, timeout: number): Promise<Given | null> {
    this.ids.add(id)
    // Whole seconds, as messages are dated.
    this._asked = Math.floor(this.machine.now() / 1000) * 1000
    let timer
    const given = await new Promise<Given | null>((resolve) => {
      this._give = resolve
      timer = setTimeout(() => resolve(null), timeout)
      for (const msg of this._early) this._hear(msg)
    })
    clearTimeout(timer)
    this.stop()
    return given
  }

  stop(): void {
    this.machine.off('message', this._onmessage)
  }

  _hear(msg: any): void {
    if (msg.from !== this.person.key || msg.data !== undefined) return
    if (this.used.includes(msg.id)) return
    if (this._asked === null) {
      this._early.push(msg)
      return
    }
    // Naming the question, it was written after it, whatever the clocks say.
    const named = msg.answering === undefined ? null : this.ids.has(msg.answering)
    const text = this.choices.length === 0 ? msg.text.trim() : pick(this.choices, msg.text)
    if (text === '' || text === null) {
      // `listen` says what it knows, if it's running.
      if (this.machine.home.lock('listen').held()) return
      this._say('Please answer one of: ' + this.choices.join(' / '))
    } else if (named === false) {
      // A button left from an earlier question, say.
      this._say('That answers another message, not what I asked last.')
    } else if (named === null && msg.at <= this._asked) {
      // Before they could have read it, so about something else.
      this._say('That is dated before my question. Please answer again, or check your clock.')
    } else if (named === null && msg.at > this.machine.now() + APART) {
      this._say("I can't take that: my clock and yours are too far apart.")
    } else {
      this._give({ id: msg.id, text })
    }
  }

  async _say(text: string): Promise<void> {
    const { id } = await this.machine.say(this.person, { text })
    if (id !== null) this.ids.add(id)
  }
}

function pick(choices: string[], text: string): string | null {
  return choices.find((choice) => matches(choice, text)) ?? null
}

// Choices as typed on the command line.
export function readChoices(choices: string[]): string[] {
  const tidied = choices.map(tidy)
  if (tidied.includes('')) throw new Problem('A choice needs a word.')
  return tidied
}
