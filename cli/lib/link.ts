import b4a from 'b4a'
import crypto from 'bare-crypto'
import { renderUnicodeCompact } from 'uqr'
import { keys, shortKey } from 'anypath/keys'
import { MOST_RELAYS, cleanName, invite, parseHello } from 'anypath/ways'
import Machine from './machine.ts'
import Problem from './problem.ts'
import type { Config, NtfyConfig, Person } from './home.ts'
import type Home from './home.ts'
import type { Net } from './types.ts'

// How `link` talks to whoever runs it.
export interface Terminal {
  print(text: string): void
  // `fresh`: what was typed before it was asked doesn't count.
  question(text: string, opts?: { fresh?: boolean }): Promise<string>
}

// Set this machine up: where its messages go, asked for as nothing is assumed.
// On an ntfy server it gets an inbox nobody could guess. Asked again, with the last answers to keep,
// until someone is linked: they may have been wrong.
export async function setUp(home: Home, terminal: Terminal, name: string): Promise<Config> {
  const saved = home.config()
  if (saved !== null && saved.people.length > 0) return saved

  terminal.print(
    'Where should messages go through? Best is one of your own:\n' +
      '  a Nostr relay your phone uses too, like wss://relay.example.org (or several, with spaces)\n' +
      '  an ntfy server, like https://ntfy.example.org'
  )
  const last = saved === null ? '' : 'relays' in saved ? saved.relays.join(' ') : saved.server
  const kept = last === '' ? '' : ' [' + last + ']'
  const typed = (await terminal.question('Address' + kept + ': ')).trim() || last
  if (/^wss?:/i.test(typed)) {
    const config: Config = { name: cleanName(name), relays: readRelays(typed), people: [] }
    home.save(config)
    return config
  }

  const server = readServer(typed)
  const before = saved !== null && !('relays' in saved) ? saved : null
  const same = before !== null && server === before.server
  terminal.print('If reading from it needs an access token, paste one. If not, press Enter.')
  const had = same && before.token !== null
  const pasted = (await terminal.question('Access token' + (had ? ' [saved]' : '') + ': ')).trim()
  const token = pasted !== '' ? pasted : had ? before.token : null
  const config: Config = {
    name: cleanName(name),
    server,
    token,
    // `up`, as push apps' topics start: a server set up to let anyone write
    // to those lets people write here too.
    inbox: same ? before.inbox : server + '/up' + b4a.toString(crypto.randomBytes(16), 'hex'),
    people: []
  }
  home.save(config)
  return config
}

// Show this machine's address, wait for someone's app to answer it, and
// add them once whoever is at the terminal says it's them: anyone who saw the
// address could answer.
export async function link(
  home: Home,
  net: Net,
  terminal: Terminal,
  opts: { now?: () => number } = {}
): Promise<Person> {
  const config = home.config()!
  const machine = new Machine(home, net, { follow: true, linking: true, now: opts.now })
  try {
    // Heard from the start, so none is lost while one is being asked about.
    const hellos: Person[] = []
    let wake = () => {}
    machine.on('message', (msg: any) => {
      const hello = msg.data === undefined ? null : parseHello(msg.data)
      if (hello === null || !home.reaches(hello.way)) return
      const { name, way, pictures = null } = hello
      const at = Math.min(msg.at, machine.now())
      hellos.push({ key: msg.from, name, way, at, pictures: { relay: pictures, at: msg.at } })
      wake()
    })
    await machine.open()
    if (!('relays' in config)) await checkWritable(net, config)
    show(home, terminal)
    terminal.print('Waiting for your phone…')

    while (true) {
      if (hellos.length === 0) await new Promise<void>((resolve) => (wake = resolve))
      const person = hellos.shift()!
      terminal.print(
        '\n' + (person.name || 'Someone') + ' wants to link. Their key: ' + shortKey(person.key)
      )
      const answer = await terminal.question('Is that the key your phone shows? [y/N] ', {
        fresh: true
      })
      if (!/^y(es)?$/i.test(answer.trim())) {
        terminal.print('Not linked. Still waiting…')
        continue
      }
      person.name = freeName(home, person)
      home.keep(person)
      const failed = await machine.send(
        person,
        'Linked. Messages from ' + config.name + ' will show here.'
      )
      if (failed !== null) {
        throw new Problem('Linked, but a message to ' + person.name + " didn't go: " + failed)
      }
      terminal.print('Linked with ' + person.name + '. A message is on its way to them.')
      return person
    }
  } finally {
    machine.close()
  }
}

// This machine's address, to scan or paste.
export function show(home: Home, terminal: Terminal): void {
  const config = home.config()!
  const { name } = config
  const { key } = keys(home.secret())
  const where = 'relays' in config ? { relays: config.relays } : { inbox: config.inbox }
  const address = invite({ key, name, ...where })
  terminal.print(renderUnicodeCompact(address))
  terminal.print(address)
  terminal.print(
    '\nScan it, or open the link on your phone. This is ' + name + ', key ' + shortKey(key)
  )
}

// People can only answer if the server lets anyone post here, so try it as
// anyone would.
async function checkWritable(net: Net, { server, inbox }: NtfyConfig): Promise<void> {
  const { status } = await net.publish(inbox, 'test').catch(() => ({ status: 0 }))
  if (status === 401 || status === 403) {
    throw new Problem(
      server +
        " doesn't let others write to this machine. On the server, run:\n\n  ntfy access '*' 'up*' write-only"
    )
  }
  if (status < 200 || status >= 300) {
    throw new Problem("Can't post to " + server + (status === 0 ? '' : ': it said ' + status))
  }
}

export function readServer(text: string): string {
  const typed = text.trim()
  let url
  try {
    url = new URL(/^https?:\/\//.test(typed) ? typed : 'https://' + typed)
  } catch {
    url = null
  }
  if (typed === '' || url === null || url.host === '' || !/^\/?$/.test(url.pathname)) {
    throw new Problem('A server address looks like https://ntfy.example.org')
  }
  return url.protocol + '//' + url.host
}

// Relays, as typed: each written one way, to compare.
export function readRelays(text: string): string[] {
  const relays = text
    .split(/[\s,]+/)
    .filter((typed) => typed !== '')
    .map(readRelay)
  const each = [...new Set(relays)]
  if (each.length > MOST_RELAYS) throw new Problem('Up to ' + MOST_RELAYS + ' relays, please.')
  return each
}

function readRelay(typed: string): string {
  let url
  try {
    url = new URL(typed)
  } catch {
    url = null
  }
  if (url === null || url.protocol !== 'wss:' || url.host === '' || url.search !== '') {
    throw new Problem('A relay looks like wss://relay.example.org')
  }
  return url.protocol + '//' + url.host + url.pathname.replace(/\/$/, '')
}

// A name `--to` can tell apart from the others'.
function freeName(home: Home, { key, name }: Person): string {
  const taken = home
    .config()!
    .people.filter((p) => p.key !== key)
    .map((p) => p.name.toLowerCase())
  const base = name || 'phone'
  let free = base
  for (let i = 2; taken.includes(free.toLowerCase()); i++) free = base + ' ' + i
  return free
}

// Who `--to` means: by name, or the only one there is.
export function choose(home: Home, to: string | undefined): Person {
  const people = home.config()?.people ?? []
  if (people.length === 0) throw new Problem('Not linked with anyone yet. Run: anypath link')
  if (to === undefined) {
    if (people.length === 1) return people[0]
    throw new Problem('To whom? Add --to with one of: ' + people.map((p) => p.name).join(', '))
  }
  const person = people.find((p) => p.name.toLowerCase() === to.trim().toLowerCase())
  if (person !== undefined) return person
  throw new Problem(
    'Not linked with "' + to + '". Linked with: ' + people.map((p) => p.name).join(', ')
  )
}
