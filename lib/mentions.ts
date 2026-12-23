// Mentions in a message's text, as each network has them, since none carries
// them any other way: Meshtastic's apps write `@!0e8666a6` (a node, so it
// survives a rename), MeshCore's `@[Root 👾]`, and on IRC and in Bitchat's
// places it's the nick itself, `@lena` or `@lena#cc3e`.

const MENTION =
  /@\[([^\]\n]{1,40})\]|@(![0-9a-f]{8})(?![0-9a-z])|(?<![^\s([{"'«„“,;:])@([^\s@]{1,64})/gi
// What can follow a nick without being in it.
const AFTER = /[.,:;!?)\]}"'»”…]$/

// Someone to mention, by whatever is known of them.
export interface Mentioned {
  // Their Meshtastic node, `!0e8666a6`.
  node?: string | null
  // Their nick on IRC, with what a bridge adds (`lena|mt`), or in a place.
  nick?: string | null
  // What they call themselves elsewhere: anything, spaces and emoji too.
  name?: string | null
}

export interface Part {
  text: string
  // For a mention: the name written, or the node's ID; null for plain text.
  name: string | null
  node: string | null
}

// How to mention someone over a carrier, so their own app knows it's them:
// their node by radio, their nick on IRC and in a place, else by name. Empty
// when nothing is known of them.
export function write(who: Mentioned, carrier: string): string {
  const node = who.node ? '@' + who.node : ''
  const nick = who.nick ? byNick(who.nick) : ''
  const name = who.name ? byName(who.name) : ''
  if (carrier === 'lora') return node || nick || name
  if (carrier === 'irc' || carrier === 'geo') return nick || name || node
  return name || nick || node
}

// Text split into plain runs and mentions, in order. Anything can follow an
// `@`, so a bare `@lena` is one only if the app says it knows the name.
export function read(text: string, known: (name: string) => boolean = () => false): Part[] {
  const parts: Part[] = []
  let at = 0
  const plain = (end: number) => {
    if (end > at) parts.push({ text: text.slice(at, end), name: null, node: null })
  }
  for (const match of text.matchAll(MENTION)) {
    const node = match[2] === undefined ? null : match[2].toLowerCase()
    const name = match[1] ?? (match[3] === undefined ? null : nickIn(match[3], known))
    if (node === null && name === null) continue
    const written = match[3] === undefined ? match[0] : '@' + name
    plain(match.index)
    parts.push({ text: written, name, node })
    at = match.index + written.length
  }
  plain(text.length)
  return parts
}

// A bridge's MeshCore nick is mentioned as MeshCore does. One that would read
// as another kind of mention goes as people on IRC write it, with no `@`.
function byNick(nick: string): string {
  if (/\|mc$/i.test(nick)) return byName(nick.slice(0, -3))
  if (/\s/.test(nick)) return byName(nick)
  return /^[[!]/.test(nick) ? nick : '@' + nick
}

function byName(name: string): string {
  const plain = name.replace(/[[\]\s]+/g, ' ').trim()
  // By character, so an emoji isn't halved.
  let cut = ''
  for (const char of plain) {
    if (cut.length + char.length > 40) break
    cut += char
  }
  return cut === '' ? '' : '@[' + cut + ']'
}

// The known name a word starts with, less what punctuation ends it.
function nickIn(word: string, known: (name: string) => boolean): string | null {
  let nick = word
  while (nick !== '' && !known(nick)) {
    if (!AFTER.test(nick)) return null
    nick = nick.slice(0, -1)
  }
  return nick === '' ? null : nick
}
