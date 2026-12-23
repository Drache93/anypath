import { withChoices } from 'anypath/choices'
import { answer as answerIn } from 'anypath/replies'
import { sourceOf } from 'anypath/source'
import { APART, from } from './machine.ts'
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
  // The last questions and what was said of each, by id: a button left from
  // one, or a reply to it, isn't for the next.
  // Absent from a file written before there were buttons.
  asked?: string[]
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
  opts: { choices?: string[]; source?: string; timeout: number }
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
    const last: Question | null = lock.read()
    const answers = (last?.answers ?? []).slice(1 - KEEP)
    const before = (last?.asked ?? []).slice(1 - KEEP)
    let asked = before
    lock.write({ to: person.key, choices, answers, asked })
    // Before it's known to have gone, as it may be there however this ends.
    const note = (id: string) => {
      asked = [...asked, id]
      lock.write({ to: person.key, choices, answers, asked })
    }

    const answer = new Answer(machine, person, choices, {
      before: { answers, asked: before },
      note,
      source: opts.source
    })
    const asks = choices.length === 0 ? text : withChoices(text, choices)
    const question = from(opts.source, asks)
    // The choices go beside the text too, for a phone to show as buttons, if
    // there's room for both.
    const { over } = machine
    const fits = over.fits(person.key, question.text, { source: opts.source, choices })
    const beside = fits ? { choices } : {}
    let id = ''
    const failed = await machine.say(person, { ...question, ...beside }, (given) => {
      id = given
      note(id)
    })
    if (failed !== null) {
      answer.stop()
      throw new Problem('Not sent: ' + failed)
    }

    const got = await answer.wait(id, opts.timeout)
    if (got === null) {
      // Naming the question, so a phone can take its buttons away.
      const late = 'Too late to answer now: ' + text.slice(0, 200)
      // A reply to it is no answer to the next question either.
      await machine.say(person, { ...from(opts.source, late), answering: id }, note)
      return null
    }
    lock.write({ to: person.key, choices, answers: [...answers, got.id], asked })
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
  return question.choices.length === 0 || pick(question.choices, answerIn(text)) !== null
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
  // Earlier questions, and the answers to them, which a server might send
  // again, by id.
  before: { answers: string[]; asked: string[] }
  // Told the id of each thing said of this question, as it goes.
  note: (id: string) => void
  // What on this machine asks.
  source: string | undefined

  // The question's own id, once it has gone out.
  _id: string

  // When the question had gone out (ms): null until then.
  _asked: number | null
  _early: any[]
  _onmessage: (msg: any) => void
  _give: (given: Given | null) => void

  constructor(
    machine: Machine,
    person: Person,
    choices: string[],
    opts: Pick<Answer, 'before' | 'note' | 'source'>
  ) {
    this.machine = machine
    this.person = person
    this.choices = choices
    this.before = opts.before
    this.note = opts.note
    this.source = opts.source

    this._id = ''
    this._asked = null
    this._early = []
    this._onmessage = (msg) => this._hear(msg)
    this._give = () => {}

    machine.on('message', this._onmessage)
  }

  // Once the question has gone out: the answer, or null after `timeout` ms.
  async wait(id: string, timeout: number): Promise<Given | null> {
    this._id = id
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
    if (this.before.answers.includes(msg.id)) return
    if (this._asked === null) {
      this._early.push(msg)
      return
    }
    // Naming the question, it was written after it, whatever the clocks say.
    const named = msg.answering === this._id
    const text = this.choices.length === 0 ? words(msg).trim() : pick(this.choices, words(msg))
    if (text === '' || text === null) {
      // `listen` says what it knows, if it's running.
      // Not of a quoted choice that doesn't name the question: that's left to us.
      const quoted = pick(this.choices, answerIn(msg.text)) !== null
      if (!quoted && this.machine.home.lock('listen').held()) return
      this._say('Please answer one of: ' + this.choices.join(' / '))
    } else if (!named && this.before.asked.includes(msg.answering)) {
      // By a button left from it, say.
      this._say('That answers an earlier question, not my last one.')
    } else if (!named && msg.at <= this._asked) {
      // Before they could have read it, so about something else.
      this._say('That is dated before my question. Please answer again, or check your clock.')
    } else if (!named && msg.at > this.machine.now() + APART) {
      this._say("I can't take that: my clock and yours are too far apart.")
    } else {
      this._give({ id: msg.id, text })
    }
  }

  _say(text: string): void {
    this.machine.say(this.person, from(this.source, text), this.note)
  }
}

function pick(choices: string[], text: string): string | null {
  return choices.find((choice) => matches(choice, text)) ?? null
}

// What they wrote, without what it quotes if it's a reply: only one that names
// what it answers, as a quote alone may be of an earlier question.
function words(msg: Incoming): string {
  return msg.answering === undefined ? msg.text : answerIn(msg.text)
}

// Choices as typed on the command line.
export function readChoices(choices: string[]): string[] {
  const tidied = choices.map(tidy)
  if (tidied.includes('')) throw new Problem('A choice needs a word.')
  return tidied
}

// What a message is from, as typed on the command line.
export function readSource(source: string | undefined): string | undefined {
  if (source === undefined) return undefined
  const tidied = sourceOf(tidy(source))
  if (tidied === null) throw new Problem('--from is a few words, up to 40 letters.')
  return tidied
}
