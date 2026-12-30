#!/usr/bin/env bare
import b4a from 'b4a'
import fs from 'bare-fs'
import os from 'bare-os'
import path from 'bare-path'
import process from 'bare-process'
import { arg, command, flag, footer, header, summary } from 'paparam'
import { shortKey } from 'anypath/keys'
import { ask, readChoices, readSource } from './lib/asking.ts'
import Home from './lib/home.ts'
import { choose, link, setUp, show } from './lib/link.ts'
import Listener from './lib/listener.ts'
import Machine from './lib/machine.ts'
import Internet from './lib/net.ts'
import Problem from './lib/problem.ts'
import { sendPicture } from './lib/picture.ts'
import Prompt from './lib/prompt.ts'
import { line, read } from './lib/reading.ts'
import { parseWords } from './lib/words.ts'
import type { Config } from './lib/home.ts'

const DIR = '--home [folder]'
const DIR_HELP = "where this machine's key and settings are kept"

const main = command(
  'anypath',
  header('Message people from this machine, and read their answers.'),
  footer('Start with: anypath link'),
  command(
    'link',
    summary('Link this machine with your phone'),
    flag('--name [name]', 'what this machine calls itself'),
    flag(DIR, DIR_HELP),
    ({ flags }) =>
      go(async () => {
        const home = open(flags)
        const terminal = new Prompt()
        const config = await setUp(home, terminal, flags.name ?? os.hostname())
        await link(home, internet(config), terminal)
      })
  ),
  command(
    'me',
    summary("Show this machine's address and who it's linked with"),
    flag(DIR, DIR_HELP),
    ({ flags }) =>
      go(() => {
        const home = open(flags)
        const config = home.config()
        if (config === null) throw new Problem('Not set up yet. Run: anypath link')
        show(home, new Prompt())
        for (const { name, key } of config.people) {
          console.log('Linked with ' + name + ', key ' + shortKey(key))
        }
      })
  ),
  command(
    'forget',
    summary('Stop talking to someone'),
    arg('<name>', 'who, as `anypath me` lists them'),
    flag(DIR, DIR_HELP),
    ({ args, flags }) =>
      go(() => {
        const home = open(flags)
        const person = choose(home, args.name)
        home.forget(person.key)
        console.log('Forgot ' + person.name + '.')
      })
  ),
  command(
    'send',
    summary('Send a message'),
    arg('<text>', 'what to say'),
    flag('--to [name]', 'who to, if linked with more than one'),
    flag('--from [name]', "what on this machine it's from, like a program or a job"),
    flag(DIR, DIR_HELP),
    ({ args, flags }) =>
      go(async () => {
        const home = open(flags)
        const person = choose(home, flags.to)
        const source = readSource(flags.from)
        const failed = await machine(home, false).send(person, said(args.text), source)
        if (failed !== null) throw new Problem('Not sent: ' + failed)
      })
  ),
  command(
    'picture',
    summary('Send a picture, over Nostr relays'),
    footer(
      'A JPEG, PNG or WebP of at most 352 KB, sealed for them like a message. They have to turn ' +
        'pictures on for this machine first, and pick the relay.'
    ),
    arg('<file>', 'the picture'),
    flag('--to [name]', 'who to, if linked with more than one'),
    flag(DIR, DIR_HELP),
    ({ args, flags }) =>
      go(async () => {
        const home = open(flags)
        const person = choose(home, flags.to)
        const data = fs.readFileSync(args.file) as Uint8Array
        const net = internet(home.config()!)
        const failed = await sendPicture(home, net, person, path.basename(args.file), data)
        if (failed !== null) throw new Problem('Not sent: ' + failed)
      })
  ),
  command(
    'ask',
    summary('Ask something and print the answer'),
    footer('Exits with 1 if no answer came in time.'),
    arg('<text>', 'the question'),
    flag('--choice|-c [word]', 'an answer to accept, once for each').multiple(),
    flag('--timeout [seconds]', 'how long to wait (default: 600)'),
    flag('--to [name]', 'who to, if linked with more than one'),
    flag('--from [name]', "what on this machine it's from, like a program or a job"),
    flag(DIR, DIR_HELP),
    ({ args, flags }) =>
      go(async () => {
        const home = open(flags)
        const person = choose(home, flags.to)
        const choices = readChoices(flags.choice ?? [])
        const timeout = milliseconds(flags.timeout ?? 600)
        const answer = await ask(machine(home, true), person, said(args.text), {
          choices,
          source: readSource(flags.from),
          timeout
        })
        if (answer === null) {
          console.error('No answer in time.')
          Bare.exit(1)
        }
        console.log(answer)
      })
  ),
  command(
    'read',
    summary('Print what you were written since the last read'),
    footer('Prints nothing if nothing came. With --wait, exits with 1 if none came in time.'),
    flag('--wait|-w', 'with nothing new, wait for the next message'),
    flag('--timeout [seconds]', 'how long to wait, with --wait (default: until one comes)'),
    flag('--json', 'print each message as a line of JSON: from, text, at'),
    flag(DIR, DIR_HELP),
    ({ flags }) =>
      go(async () => {
        const home = open(flags)
        choose(home, home.config()?.people[0]?.name)
        const timeout = flags.timeout === undefined ? undefined : milliseconds(flags.timeout)
        if (timeout !== undefined && !flags.wait) throw new Problem('--timeout goes with --wait.')
        const some = await read(
          home,
          internet(home.config()!),
          (messages) => {
            const lines = messages.map((m) => {
              const { from, text } = m
              const at = new Date(m.at).toISOString()
              return (flags.json ? JSON.stringify({ from, text, at }) : line(m)) + '\n'
            })
            out(lines.join(''))
          },
          { wait: flags.wait, timeout, log: (text) => console.error(text) }
        )
        if (!some && flags.wait) Bare.exit(1)
      })
  ),
  command(
    'listen',
    summary('Run what you allow, when asked by message'),
    footer('The words and what each runs are in commands.json, in the --home folder.'),
    flag(DIR, DIR_HELP),
    ({ flags }) =>
      go(async () => {
        const home = open(flags)
        choose(home, home.config()?.people[0]?.name)
        const file = path.join(home.dir, 'commands.json')
        const json = home.words()
        if (json === null) {
          throw new Problem(
            'Say what each word runs in ' + file + ', like:\n\n  { "status": ["uptime"] }'
          )
        }
        const words = parseWords(json, file)
        const lock = home.lock('listen')
        if (!lock.take()) throw new Problem('Already listening.')
        lock.write(words.map((w) => w.word))

        const log = (text: any) => console.log(new Date().toISOString() + ' ' + text)
        const me = machine(home, true, home.heard())
        me.on('log', log)
        new Listener(me, words).on('log', log)
        await new Promise<void>((resolve) => {
          me.on('update', () => {
            if (me.live) resolve()
          })
        })
        log('listening for ' + words.map((w) => w.word).join(', '))
        await new Promise(() => {}) // until it's stopped
      })
  )
)

if (Bare.argv.length <= 2) console.log(main.help())
else {
  try {
    main.parse(spaced(Bare.argv.slice(2)))
  } catch (err: any) {
    if (err.name !== 'Bail') throw err
    // Such as "MISSING_ARG: <text>".
    console.error(err.message + '\nSee: anypath --help')
    Bare.exit(2)
  }
}

// What follows `--` is text, even if it starts with a dash. The parser has no
// such rule, but takes an argument that starts with a space as it is.
function spaced(argv: string[]): string[] {
  const i = argv.indexOf('--')
  return i === -1 ? argv : [...argv.slice(0, i), ' ' + argv.slice(i + 1).join(' ')]
}

// Print, or fail if it can't be, where console.log would say nothing.
function out(text: string): void {
  const data = b4a.from(text)
  try {
    for (let i = 0; i < data.byteLength;) i += fs.writeSync(1, data.subarray(i))
  } catch (err: any) {
    throw new Problem("Can't print: " + err.message)
  }
}

function milliseconds(seconds: unknown): number {
  const n = Number(seconds)
  if (!(n > 0 && n <= 86400)) throw new Problem('--timeout is in seconds, up to a day.')
  return n * 1000
}

function said(text: string): string {
  if (text.trim() === '') throw new Problem('There is nothing to say.')
  return text.trim()
}

function open(flags: any): Home {
  const dir = flags.home ?? process.env.ANYPATH_HOME ?? path.join(os.homedir(), '.anypath')
  return new Home(path.resolve(dir))
}

function machine(home: Home, follow: boolean, state?: any): Machine {
  return new Machine(home, internet(home.config()!), { follow, state })
}

function internet(config: Config): Internet {
  return 'relays' in config ? new Internet(null, null) : new Internet(config.server, config.token)
}

// Run a command to its end and stop, open connections and all. What the
// person can put right is said in a line.
async function go(run: () => unknown): Promise<void> {
  try {
    await run()
  } catch (err) {
    if (!(err instanceof Problem)) throw err
    console.error(err.message)
    Bare.exit(2)
  }
  Bare.exit(0)
}
