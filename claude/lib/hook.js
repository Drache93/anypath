import fs from 'fs'
import os from 'os'
import path from 'path'
import nudge from './nudge.js'
import Waiting from './waiting.js'

// What Claude Code runs for each event, given on stdin. The phone's address
// and this plugin's key are in address.json, beside the built files.
let waiting = null
try {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'))
  const home = path.join(os.tmpdir(), 'claude-nudge-' + os.userInfo().uid)
  // Others on this computer can write beside it: one of theirs isn't used.
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const { uid, mode } = fs.lstatSync(home)
  if (uid !== os.userInfo().uid || (mode & 0o077) !== 0) throw new Error('not our folder')
  waiting = new Waiting(path.join(home, event.session_id))
  // For tests: how long to wait before nudging.
  const wait = process.env.NUDGE_WAIT
  await nudge(event, waiting, send, wait === undefined ? {} : { wait: Number(wait) })
} catch (err) {
  // Never in the chat's way.
  waiting?.log(err.stack)
}
// Whatever a relay left open must not keep this running.
process.exit()

async function send(text, answering) {
  const file = new URL('../address.json', import.meta.url)
  const address = JSON.parse(fs.readFileSync(file, 'utf8'))
  // Loaded only when there's something to send: hooks run on every tool.
  const { default: send } = await import('./send.js')
  return send(address, text, answering)
}
