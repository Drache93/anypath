import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import { decrypt, deviceKeys, vapidKeys } from 'anypath/push'
import { ask } from '../lib/asking.ts'
import { choose } from '../lib/link.ts'
import Listener from '../lib/listener.ts'
import Machine from '../lib/machine.ts'
import { parseWords } from '../lib/words.ts'
import { Phone, SERVER, setup, settle, until } from './fake.ts'

function listen(all: Awaited<ReturnType<typeof setup>>, words: object) {
  const { home, net, now } = all
  const machine = new Machine(home, net, { now, follow: true, state: home.heard() })
  const listener = new Listener(machine, parseWords(words, 'commands.json'))
  return { machine, listener }
}

test('a word runs its command, and what it says is the answer', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, { status: ['echo', 'all fine'], quiet: ['true'] })
  await machine.open()
  all.phone.say('Status ')
  await until(() => all.phone.got.length > 0)
  all.phone.say('quiet')
  await until(() => all.phone.got.length > 1)
  t.alike(all.phone.got, ['all fine', 'Done.'])
  machine.close()
})

test('failing, missing and slow commands say so', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, {
    fail: ['sh', '-c', 'echo oops >&2; exit 3'],
    missing: ['/no/such/program'],
    slow: { run: ['sleep', '20'], timeout: 0.1 }
  })
  await machine.open()
  for (const word of ['fail', 'missing', 'slow']) all.phone.say(word)
  await until(() => all.phone.got.length > 2)
  t.is(all.phone.got[0], 'fail failed (3)\noops')
  t.ok(all.phone.got[1].startsWith("missing couldn't start"))
  t.is(all.phone.got[2], 'slow stopped after 0.1 s')
  machine.close()
})

test('nothing else in a message reaches the command', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, { status: ['echo', 'fine'] })
  await machine.open()
  all.phone.say('status; rm -rf /')
  await until(() => all.phone.got.length > 0)
  t.alike(all.phone.got, ['I only know: status'])
  machine.close()
})

test('strangers are ignored, and so is anyone forgotten', async (t) => {
  const all = await setup(t)
  const { machine, listener } = listen(all, { status: ['echo', 'fine'] })
  await machine.open()
  const stranger = new Phone(all.server, all.key, all.inbox, 'upstranger')
  stranger.say('status')
  all.home.forget(all.phone.key)
  all.phone.say('status')
  await settle()
  await listener.idle
  await settle()
  t.is(stranger.got.length, 0)
  t.is(all.phone.got.length, 0)
  machine.close()
})

test('unknown words are answered once a minute, so two machines never chatter', async (t) => {
  const all = await setup(t)
  const { machine, listener } = listen(all, { status: ['echo', 'fine'] })
  await machine.open()
  for (let i = 0; i < 5; i++) all.phone.say('hm ' + i)
  await settle()
  await listener.idle
  await settle()
  t.is(all.phone.got.length, 1)
  all.server.time += 61
  all.phone.say('hm')
  await until(() => all.phone.got.length > 1)
  t.is(all.phone.got.length, 2)
  machine.close()
})

test('what came while stopped is read on the next start: run if fresh, not if old', async (t) => {
  const all = await setup(t)
  const file = path.join(all.dir, 'ran')
  const words = { add: ['sh', '-c', 'echo x >> ' + file] }
  const first = listen(all, words)
  await first.machine.open()
  first.machine.close()

  all.server.time += 60
  all.phone.say('add')
  await settle()
  all.server.time += 60
  const second = listen(all, words)
  await until(() => all.phone.got.length > 0)
  t.is(all.phone.got[0], 'Done.')
  second.machine.close()

  all.phone.say('add')
  await settle()
  all.server.time += 20 * 60
  const third = listen(all, words)
  await until(() => all.phone.got.length > 1)
  t.ok(/20 minutes late/.test(all.phone.got[1]))
  third.machine.close()
  t.is(String(fs.readFileSync(file)), 'x\n', 'once')
})

test('a message is noted before it runs, so a crash never runs it twice', async (t) => {
  const all = await setup(t)
  const { machine, listener } = listen(all, { slow: ['sleep', '0.3'] })
  await machine.open()
  all.phone.say('slow')
  await until(() => all.home.heard()!.seen.length > 0)
  const seen = all.home.heard()!.seen
  t.is(all.phone.got.length, 0, 'still running')

  // Started again as it was then.
  const again = listen(all, { slow: ['echo', 'twice'] })
  await again.machine.open()
  await settle()
  await again.listener.idle
  t.alike(all.home.heard()!.seen, seen)
  await listener.idle
  await settle()
  t.alike(all.phone.got, ['Done.'])
  machine.close()
  again.machine.close()
})

test('an answer to a question is left to the question; other words still run', async (t) => {
  const all = await setup(t)
  const { machine, listener } = listen(all, { status: ['echo', 'fine'], yes: ['echo', 'ran!'] })
  await machine.open()
  const asker = new Machine(all.home, all.net, { now: all.now, follow: true })
  const asking = ask(asker, choose(all.home, undefined), 'Go?', { choices: ['yes'], timeout: 5000 })
  await until(() => all.phone.got.length > 0)
  all.server.time += 5
  all.phone.say('status')
  await until(() => all.phone.got.includes('fine'))
  all.phone.say('yes')
  t.is(await asking, 'yes')
  await settle()
  await listener.idle
  await settle()
  t.absent(all.phone.got.includes('ran!'))
  asker.close()
  machine.close()
})

test('a new address from someone linked is kept, an older one is not', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, { status: ['true'] })
  await machine.open()
  all.phone.hello('phone', 'https://ntfy.example.org/upnew')
  await until(() => JSON.stringify(all.home.config()).includes('upnew'))
  all.server.time -= 100
  all.phone.hello('phone', 'https://ntfy.example.org/upold')
  await settle()
  t.alike(all.home.config()!.people[0].way, { topic: 'https://ntfy.example.org/upnew' })
  machine.close()
})

test('after a drop it connects again by itself', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, { status: ['echo', 'fine'] })
  await machine.open()
  for (const socket of [...all.server.sockets]) {
    if (socket.topics.includes('upmachine')) socket.destroy()
  }
  await settle()
  t.absent(machine.carrier.live())
  all.phone.say('status')
  await until(() => all.phone.got.length > 0)
  t.alike(all.phone.got, ['fine'])
  machine.close()
})

test('commands.json: what is wrong is said, by word', (t) => {
  const bad: [unknown, RegExp][] = [
    [[], /should be words/],
    [{}, /no words yet/],
    [{ a: 'uptime' }, /"a" should run a list/],
    [{ a: [] }, /"a" should run a list/],
    [{ a: ['x'], A: ['y'] }, /twice/],
    [{ a: { run: ['x'], timeout: 'soon' } }, /timeout/]
  ]
  for (const [json, says] of bad) t.exception(() => parseWords(json, 'commands.json'), says)
  t.alike(parseWords({ ' Back  up ': { run: ['b'], timeout: 5 } }, 'f'), [
    { word: 'Back up', run: ['b'], timeout: 5000 }
  ])
})

test('a message dated in the future is not run: its age is unknown', async (t) => {
  const all = await setup(t)
  const { machine } = listen(all, { restart: ['echo', 'ran'] })
  await machine.open()
  all.server.time += 7200
  all.phone.say('restart')
  all.server.time -= 7200
  await until(() => all.phone.got.length > 0)
  t.ok(/clock/.test(all.phone.got[0]))
  machine.close()
})

test('someone with a new address keeps the name they were linked by', async (t) => {
  const all = await setup(t)
  const second = new Phone(all.server, all.key, all.inbox, 'upsecond')
  all.home.keep({ key: second.key, name: 'phone 2', way: { topic: second.inbox }, at: 0 })
  const { machine } = listen(all, { status: ['true'] })
  await machine.open()
  second.hello('phone', 'https://ntfy.example.org/upnew')
  await until(() => JSON.stringify(all.home.config()).includes('upnew'))
  t.is(all.home.person(second.key)!.name, 'phone 2')
  machine.close()
})

test('a phone reached by push gets the answer there', async (t) => {
  const all = await setup(t)
  const device = deviceKeys()
  const push = { endpoint: SERVER + '/upx?up=1', p256dh: device.publicKey, auth: device.auth }
  const person = all.home.person(all.phone.key)!
  all.home.keep({ ...person, way: { push, vapid: vapidKeys() } })
  all.net.post = (url: string, init: any) => {
    t.is(url, push.endpoint)
    all.phone.carrier.take(JSON.parse(b4a.toString(decrypt(device, init.body)!)))
    return Promise.resolve({ status: 200, headers: { get: () => null } })
  }
  const { machine } = listen(all, { status: ['echo', 'fine'] })
  await machine.open()
  all.phone.say('status')
  await until(() => all.phone.got.length > 0)
  t.alike(all.phone.got, ['fine'])
  machine.close()
})

test('with the clock here behind, an old message that looks new is not run', async (t) => {
  const all = await setup(t)
  all.phone.say('x')
  const words = { restart: ['echo', 'ran'] }
  const first = listen(all, words)
  await first.machine.open()
  first.machine.close()
  all.phone.say('restart')
  await settle()
  const then = all.now()
  all.server.time += 7200
  const { machine } = listen({ ...all, now: () => then }, words)
  await until(() => all.phone.got.some((text) => /clock/.test(text)))
  t.absent(all.phone.got.includes('ran'))
  t.ok(all.phone.got.some((text) => /my clock is wrong/.test(text)))
  machine.close()
})
