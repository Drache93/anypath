import Problem from './problem.ts'

// One word, or few, that someone can send, and what runs then: a program
// and its arguments, fixed here. Nothing from the message goes into it.
export interface Word {
  word: string
  run: string[]
  // How long it may take, in ms.
  timeout: number
}

const TIMEOUT = 60

// commands.json, read by hand-written rules:
//
//   {
//     "status": ["uptime"],
//     "backup": { "run": ["/usr/local/bin/backup", "--now"], "timeout": 600 }
//   }
export function parseWords(json: unknown, file: string): Word[] {
  const wrong = (what: string) => new Problem(file + ': ' + what)
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw wrong('should be words and what each one runs, like { "status": ["uptime"] }')
  }
  const words: Word[] = []
  for (const [name, value] of Object.entries(json)) {
    const word = tidy(name)
    const { run, timeout = TIMEOUT } = Array.isArray(value) ? { run: value } : (value ?? {})
    if (word === '') throw wrong('a word is empty')
    if (words.some((w) => matches(w.word, word))) throw wrong('"' + word + '" is there twice')
    if (!Array.isArray(run) || run.length === 0 || !run.every((a) => typeof a === 'string')) {
      throw wrong('"' + word + '" should run a list: the program, then each argument')
    }
    if (typeof timeout !== 'number' || !(timeout > 0 && timeout <= 86400)) {
      throw wrong('"' + word + '" has a timeout that is not seconds, up to a day')
    }
    words.push({ word, run, timeout: timeout * 1000 })
  }
  if (words.length === 0) throw wrong('has no words yet')
  return words
}

// The same words, however they were spaced or capitalised: phones start a
// message with a capital.
export function matches(word: string, text: string): boolean {
  return tidy(word).toLowerCase() === tidy(text).toLowerCase()
}

export function tidy(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}
