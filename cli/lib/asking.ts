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
  const lock = home.lock(NAME)
  await lock.wait()
  try {
    await machine.open()
    const answers = (lock.read()?.answers ?? []).slice(-20)
    lock.write({ to: person.key, choices, answers })

    const asked = Math.floor(machine.now() / 1000) * 1000
    const answer = wait(machine, person, choices, asked, opts.timeout)
    const question = choices.length === 0 ? text : text + '\n\nAnswer: ' + choices.join(' / ')
    const failed = await machine.send(person, question)
    if (failed !== null) {
      answer.stop()
      throw new Problem('Not sent: ' + failed)
    }

    const got = await answer.done
    if (got === null) {
      await machine.send(person, 'Too late to answer now: ' + text.slice(0, 200))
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
  const lock: Lock = home.lock(NAME)
  const question: Question | null = lock.read()
  if (question === null) return false
  if (question.answers.includes(msg.id!)) return true
  if (msg.from !== question.to || !lock.held()) return false
  return question.choices.length === 0 || pick(question.choices, msg.text) !== null
}

// The choices of the question waiting now for `key`, if there's one.
export function waiting(home: Home, key: string): string[] {
  const lock = home.lock(NAME)
  const question: Question | null = lock.read()
  return question !== null && question.to === key && lock.held() ? question.choices : []
}

function wait(
  machine: Machine,
  person: Person,
  choices: string[],
  asked: number,
  timeout: number
): { done: Promise<{ id: string; text: string } | null>; stop: () => void } {
  let stop = () => {}
  const done = new Promise<{ id: string; text: string } | null>((resolve) => {
    const finish = (answer: { id: string; text: string } | null) => {
      clearTimeout(timer)
      machine.off('message', onmessage)
      resolve(answer)
    }
    const timer = setTimeout(() => finish(null), timeout)
    const onmessage = (msg: any) => {
      if (msg.from !== person.key || msg.data !== undefined) return
      const text = choices.length === 0 ? msg.text.trim() : pick(choices, msg.text)
      if (text === '' || text === null) {
        // `listen` says what it knows, if it's running.
        if (!machine.home.lock('listen').held()) {
          machine.send(person, 'Please answer one of: ' + choices.join(' / '))
        }
        return
      }
      // Written before they could have read the question, so it's about
      // something else.
      if (msg.at <= asked) {
        machine.send(person, 'That was sent before my question. Please answer again.')
        return
      }
      finish({ id: msg.id, text })
    }
    machine.on('message', onmessage)
    stop = () => finish(null)
  })
  return { done, stop }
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
