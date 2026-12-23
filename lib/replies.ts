// Replies and reactions as text, for where a message can't say what it
// answers any other way, or is read by someone who sees only its words: ↩️,
// who said it and its first two words, then the answer, as people on IRC
// asked for: `↩️ "mirco: and the…": 👍`.

// How a quote opens, with the emoji mark or as some write it without.
const OPEN = '↩️ "'
const BARE = '↩ "'
// The most of a text that can be the quote: a long name, and its words.
const LONGEST = 256

export interface Quoted {
  // Who said it, as the others know them.
  name: string
  // Its first words, as `words` cuts them.
  words: string
}

// What goes before the answer. `text` is the whole message answered; with
// none, as when it was private and this isn't, only who said it.
export function prefix(name: string, text: string | null): string {
  if (text === null) return '↩️ ' + name + ': '
  // Only our own quote marks in it, so `read` can tell where it ends.
  return '↩️ "' + unmarked(name) + ': ' + words(text) + '": '
}

// What a message as text says it answers, and the answer itself; null for
// any that quotes nothing. The name is taken to end at the first colon, and
// all of it is only a claim.
export function read(text: string): (Quoted & { answer: string }) | null {
  const open = text.startsWith(OPEN) ? OPEN : BARE
  // Looked for only as far as a quote can go, and once: anyone can send a
  // text, and an app reads a whole conversation of them.
  const head = text.slice(0, LONGEST)
  const end = head.indexOf('"', open.length)
  const at = head.indexOf(': ', open.length)
  if (!head.startsWith(open) || at === -1 || at >= end || !head.startsWith('": ', end)) return null
  return {
    name: head.slice(open.length, at),
    words: head.slice(at + 2, end),
    answer: text.slice(end + 3)
  }
}

// The answer alone, for an app that shows what it answers itself: for a
// message known to be a reply, as any line can begin the way one does.
export function answer(text: string): string {
  return read(text)?.answer ?? text.replace(/^↩\uFE0F? [^:]*: /, '')
}

// The same reply without the words it quotes: only who said them.
export function unquoted(text: string): string {
  const quoted = read(text)
  return quoted === null ? text : prefix(quoted.name, null) + quoted.answer
}

// How a reply quotes a message: two words, marked as cut if there were more.
// Two messages that begin alike are quoted alike.
export function words(text: string): string {
  const all = text.trim().split(/\s+/)
  const two = all.slice(0, 2).join(' ')
  // By character, so an emoji isn't halved.
  const cut = [...two.slice(0, 40)].slice(0, 20).join('')
  return unmarked(all.length > 2 || cut.length < two.length ? cut + '…' : cut)
}

function unmarked(text: string): string {
  return text.replaceAll('"', "'")
}
