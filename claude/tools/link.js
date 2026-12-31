import fs from 'fs'
import b4a from 'b4a'
import { renderUnicodeCompact } from 'uqr'
import { keys, shortKey } from 'anypath/keys'
import { invite, parseHello, parseInvite } from 'anypath/ways'
import connect from '../lib/relays.js'

// How long a relay's messages get to be opened.
const REST = 1000

// Link the plugin with a phone, once.
//
//   node tools/link.js start <state file> <name> <relay>...
//     makes the plugin's key and prints the address to add in ekho, and its code
//   node tools/link.js finish <state file> [<phone's key, as ekho shows it> <address file>]
//     prints the keys of the phones that answered; given one, writes the
//     address file for it, which the plugin reads from plugin/address.json
//
// Behind a proxy, as in the cloud, set NODE_USE_ENV_PROXY=1.
const [step, file, ...rest] = process.argv.slice(2)

if (step === 'start') {
  const [name, ...relays] = rest
  const { secret, key } = keys()
  const link = invite({ key, relays, name })
  if (parseInvite(link) === null) throw new Error('give one to five relays, each as wss://…')
  const state = { secret: b4a.toString(secret, 'hex'), relays }
  fs.writeFileSync(file, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(link)
  console.log(renderUnicodeCompact(link))
  console.log('key', shortKey(key))
} else {
  const { secret, relays } = JSON.parse(fs.readFileSync(file, 'utf8'))
  const phones = new Map()
  // The key is new, so all that was ever sent to it is asked for. It comes in
  // any order: the last said is kept by its date.
  const opts = { since: 0, strangerLimit: 1000 }
  const carrier = await connect(b4a.from(secret, 'hex'), relays, opts, (msg) => {
    const hello = msg.data === undefined ? null : parseHello(msg.data)
    if (hello === null || !('relays' in hello.way)) return
    const short = shortKey(msg.from)
    if (phones.has(short) && phones.get(short).written >= msg.written) return
    phones.set(short, { phone: msg.from, written: msg.written, ...hello })
  })
  if (carrier === null) throw new Error('no relay answered')
  await new Promise((resolve) => setTimeout(resolve, REST))
  for (const [short, { name, way }] of phones) {
    // Anyone with the link can answer: spelled out, a URL can't move the cursor.
    console.log(short, name, way.relays.map((url) => new URL(url).href).join(' '))
  }
  const [short, out] = rest
  if (short !== undefined) {
    const found = phones.get(short)
    if (found === undefined) throw new Error('no phone with that key')
    const address = { secret, phone: found.phone, relays: found.way.relays }
    fs.writeFileSync(out, JSON.stringify(address, null, 2) + '\n', { mode: 0o600 })
    // The mode above is only for a new file.
    fs.chmodSync(out, 0o600)
    console.log('linked')
  }
  process.exit()
}
