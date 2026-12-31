import test from 'brittle'
import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { WebSocketServer } from 'ws'
import { keys, shortKey } from 'anypath/keys'
import { hello, parseInvite } from 'anypath/ways'
import FakeRelay from '../../test/nostr/fake-relay.ts'
import connect from '../lib/relays.js'
import send from '../lib/send.js'

const PERMISSION = { hook_event_name: 'Notification', notification_type: 'permission_prompt' }

// The built plugin, run as Claude Code runs it, over relays on this computer.
test('the built hook reaches a phone, signed, with one relay down', async (t) => {
  const plugin = keys()
  const phone = keys()
  const relay = await serve(t)
  const relays = [relay.url, 'ws://127.0.0.1:9']
  const dir = folder(t)
  fs.cpSync(new URL('../plugin/dist', import.meta.url), path.join(dir, 'dist'), { recursive: true })
  const address = { secret: hex(plugin.secret), phone: phone.key, relays }
  fs.writeFileSync(path.join(dir, 'address.json'), JSON.stringify(address))

  const env = { PATH: process.env.PATH, TMPDIR: dir, NUDGE_WAIT: '50' }
  const input = JSON.stringify({ session_id: 's1', cwd: '/home/user/garden', ...PERMISSION })
  const { code, said } = await run([path.join(dir, 'dist/hook.mjs')], { env, input })
  t.is(code, 0)
  t.is(said, '', 'nothing for Claude to read')

  t.is(relay.events.length, 1)
  const heard = await read(phone, relay.url)
  t.is(heard.length, 1)
  t.is(heard[0].from, plugin.key)
  t.ok(heard[0].text.startsWith('Waiting for you in garden'))
  t.absent(JSON.stringify(relay.events).includes(plugin.key), 'nothing kept says who wrote')

  // Answered: another run of it ticks the same message.
  const answer = { session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'yes', cwd: '/x' }
  await run([path.join(dir, 'dist/hook.mjs')], { env, input: JSON.stringify(answer) })
  const all = await read(phone, relay.url)
  t.is(all.length, 2)
  const ticked = all.find((msg) => msg.answering !== undefined)
  t.is(ticked.answering, heard[0].id)
  t.ok(ticked.text.endsWith(': ✅'))
})

test('a phone is linked by the key it shows, and no other', async (t) => {
  const relay = await serve(t)
  const dir = folder(t)
  const state = path.join(dir, 'link.json')
  const out = path.join(dir, 'address.json')

  const tool = 'tools/link.js'
  const made = await run([tool, 'start', state, 'Claude waiting', 'wss://relay.example'])
  // Links take only wss, and this is a test's own relay.
  const { secret } = JSON.parse(fs.readFileSync(state, 'utf8'))
  fs.writeFileSync(state, JSON.stringify({ secret, relays: [relay.url] }))
  const { key } = keys(new Uint8Array(Buffer.from(secret, 'hex')))
  t.ok(made.said.includes(shortKey(key)))

  const phone = keys()
  const other = keys()
  const way = { relays: ['wss://relay.example'] }
  const old = { relays: ['wss://old.example'] }
  const now = Date.now()
  const answers = [
    { from: other, way, at: now },
    { from: phone, way, at: now },
    { from: phone, way: old, at: now - 3_600_000 }
  ]
  for (const { from, way, at } of answers) {
    const carrier = await connect(from.secret, [relay.url], { now: () => at })
    const to = { channel: false, addresses: { nostr: [key] } }
    const sent = new Promise((resolve) => carrier.on('sent', resolve))
    carrier.send(to, { text: '', data: hello({ name: 'phone', way }) })
    t.is((await sent).state, 'sent')
    carrier.detach(relay.url)
  }

  t.not((await run([tool, 'finish', state, 'npub1nobody', out])).code, 0)
  t.is((await run([tool, 'finish', state, shortKey(phone.key), out])).code, 0)
  t.alike(JSON.parse(fs.readFileSync(out, 'utf8')), { secret, phone: phone.key, ...way })
})

test('sent once one relay took it, whatever another said', async (t) => {
  const phone = keys()
  const refusing = await serve(t, { refuse: true })
  const relay = await serve(t, { delay: 200 })
  const relays = [refusing.url, relay.url, relay.url]
  t.is((await send({ secret: hex(keys().secret), phone: phone.key, relays }, 'hi')).failed, null)
  t.is((await read(phone, relay.url)).length, 1)

  const only = { secret: hex(keys().secret), phone: phone.key, relays: [refusing.url] }
  t.is((await send(only, 'hi')).failed, 'blocked: no')
})

test('the address made is one ekho takes', async (t) => {
  const state = path.join(folder(t), 'link.json')
  const relays = ['wss://a.example', 'wss://b.example']
  const { said } = await run(['tools/link.js', 'start', state, 'Claude waiting', ...relays])
  const invite = parseInvite(said.split('\n')[0])
  t.alike(invite.relays, relays)
  t.is(invite.name, 'Claude waiting')
})

test('a relay ekho would refuse makes no key', async (t) => {
  const state = path.join(folder(t), 'link.json')
  for (const relays of [[], ['relay.example'], Array(6).fill('wss://a.example')]) {
    const { code } = await run(['tools/link.js', 'start', state, 'Claude', ...relays])
    t.not(code, 0)
    t.absent(fs.existsSync(state))
  }
})

test('a folder others can write in is not used', async (t) => {
  const dir = folder(t)
  const home = path.join(dir, 'claude-nudge-' + os.userInfo().uid)
  fs.mkdirSync(home)
  fs.chmodSync(home, 0o777)
  const env = { PATH: process.env.PATH, TMPDIR: dir, NUDGE_WAIT: '50' }
  await run(['plugin/dist/hook.mjs'], {
    env,
    input: JSON.stringify({ session_id: 's1', cwd: '/x', ...PERMISSION })
  })
  t.alike(fs.readdirSync(home), [])
})

async function serve(t, { refuse = false, delay = 0 } = {}) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => server.on('listening', resolve))
  const relay = new FakeRelay('ws://127.0.0.1:' + server.address().port)
  server.on('connection', (ws) => {
    const socket = relay.connect()
    socket.on('data', (data) => ws.send(data))
    ws.on('message', (data) => {
      const [type, event] = JSON.parse(data)
      if (type !== 'EVENT') return socket.write(data.toString())
      if (refuse) return ws.send(JSON.stringify(['OK', event.id, false, 'blocked: no']))
      setTimeout(() => socket.write(data.toString()), delay)
    })
    ws.on('close', () => socket.end())
  })
  t.teardown(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  return relay
}

async function read(who, url) {
  const heard = []
  const carrier = await connect(who.secret, [url], {}, (msg) => heard.push(msg))
  carrier.detach(url)
  return heard
}

function run(args, { env = process.env, input = '' } = {}) {
  const child = spawn('node', args, { env, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.end(input)
  let said = ''
  child.stdout.on('data', (data) => (said += data))
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, said })))
}

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true }))
  return dir
}

function hex(bytes) {
  return Buffer.from(bytes).toString('hex')
}
