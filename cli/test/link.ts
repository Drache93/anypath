import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { shortKey } from 'anypath/keys'
import { parseInvite } from 'anypath/ways'
import Home from '../lib/home.ts'
import { choose, link, readServer, setUp } from '../lib/link.ts'
import Problem from '../lib/problem.ts'
import { FakeTerminal, Phone, ntfy, setup, until } from './fake.ts'
import type { NtfyConfig } from '../lib/home.ts'

test('setting up asks for the server and makes an inbox nobody could guess', async (t) => {
  const { dir } = await setup(t, { alone: true })
  const home = new Home(path.join(dir, 'new'))
  const terminal = new FakeTerminal(['ntfy.example.org/', ' secret '])
  const config = (await setUp(home, terminal, 'server')) as NtfyConfig
  t.is(config.server, 'https://ntfy.example.org')
  t.is(config.token, 'secret')
  t.ok(/^https:\/\/ntfy\.example\.org\/up[0-9a-f]{32}$/.test(config.inbox))
  t.absent(terminal.asked[0].includes('['), 'no server suggested')

  // Nobody linked yet: asked again, and Enter keeps each.
  t.alike(await setUp(home, new FakeTerminal([]), 'server'), config)
  // Another server never gets the first one's token.
  const other = new FakeTerminal(['other.example.org'])
  const moved = (await setUp(home, other, 'server')) as NtfyConfig
  t.is(moved.token, null)
  t.not(moved.inbox, config.inbox)
})

test('only its user can read the key and settings', async (t) => {
  const { home } = await setup(t)
  t.is(fs.statSync(home.dir).mode & 0o777, 0o700)
  for (const file of ['key', 'config.json']) {
    t.is(fs.statSync(path.join(home.dir, file)).mode & 0o777, 0o600, file)
  }
})

test('linking: the phone answers, whoever is there says yes, a message goes back', async (t) => {
  const { server, home, phone, net, now } = await setup(t, { alone: true })
  const terminal = new FakeTerminal(['y'])
  const linking = link(home, net, terminal, { now })
  await until(() => terminal.printed.includes('Waiting'))
  const address = terminal.printed.split('\n').find((line) => line.startsWith('anypath:'))!
  t.alike((parseInvite(address) as any).inbox, ntfy(home).inbox)

  phone.hello()
  const person = await linking
  t.is(person.key, phone.key)
  t.ok(terminal.printed.includes(shortKey(phone.key)), 'their key is shown to compare')
  t.is(home.config()!.people[0].name, 'phone')
  await until(() => phone.got.length > 0)
  t.ok(phone.got[0].startsWith('Linked.'))
  t.is(server.sockets.length, 1, 'only the phone is still connected')
})

test('someone else who answers first is refused, and not kept', async (t) => {
  const { server, home, phone, key, inbox, net, now } = await setup(t, { alone: true })
  const other = new Phone(server, key, inbox, 'upother')
  const terminal = new FakeTerminal(['', 'yes'])
  const linking = link(home, net, terminal, { now })
  await until(() => terminal.printed.includes('Waiting'))
  other.hello('phone')
  phone.hello('phone')
  t.is((await linking).key, phone.key)
  t.alike(
    home.config()!.people.map((p) => p.key),
    [phone.key]
  )
  t.is(other.got.length, 0)
})

test('a second phone of the same name gets a name of its own', async (t) => {
  const { server, home, key, inbox, net, now } = await setup(t)
  const second = new Phone(server, key, inbox, 'upsecond')
  const terminal = new FakeTerminal(['y'])
  const linking = link(home, net, terminal, { now })
  await until(() => terminal.printed.includes('Waiting'))
  second.hello('Phone')
  t.is((await linking).name, 'Phone 2')
})

test('a server that lets nobody else write says what to change', async (t) => {
  const { server, home, net, now } = await setup(t, { alone: true })
  server.status = 403
  await t.exception(link(home, net, new FakeTerminal([]), { now }), /ntfy access/)
})

test('server addresses, as people type them', (t) => {
  t.is(readServer('http://10.0.0.2:8080/'), 'http://10.0.0.2:8080')
  for (const bad of ['', 'https://', 'https://ntfy.example.org/topic', 'a b']) {
    t.exception(() => readServer(bad), Problem)
  }
})

test('who a message is for: the only one, or by name', async (t) => {
  const { home } = await setup(t)
  t.is(choose(home, undefined).name, 'phone')
  t.is(choose(home, 'PHONE').name, 'phone')
  t.exception(() => choose(home, 'nobody'), /Linked with: phone/)
  home.keep({ ...choose(home, 'phone'), key: 'cd'.repeat(32), name: 'tablet' })
  t.exception(() => choose(home, undefined), /--to/)
  home.forget('cd'.repeat(32))
  t.is(choose(home, undefined).name, 'phone')
})
