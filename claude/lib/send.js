import b4a from 'b4a'
import connect from './relays.js'

const TIMEOUT = 20_000
// The first relay to take it is enough: how long the others get to.
const REST = 1000

// Send `text` to the phone in `address`, sealed to it and signed with this
// plugin's key, through the relays the phone reads. `answering` is the `ref` of
// the one it answers. Resolves to { failed, ref }: null once a relay has it, else
// why not, and its name. Only this file and relays.js know how it travels.
export default async function send({ secret, phone, relays }, text, answering) {
  // It's never written to, so nothing from before is asked for.
  const since = Math.floor(Date.now() / 1000)
  const carrier = await connect(b4a.from(secret, 'hex'), relays, { since })
  if (carrier === null) return { failed: 'NOSTR_OFFLINE', ref: null }
  let ref = null
  const failed = await new Promise((resolve) => {
    // One relay may refuse before another takes it, and its reason stays.
    carrier.on('sent', (sent) => resolve(sent.state === 'sent' ? null : sent.reason))
    const sent = carrier.send(
      { channel: false, addresses: { nostr: [phone] } },
      { text, answering },
      { relays }
    )
    ref = sent.ref ?? null
    if (sent.state === 'failed') resolve(sent.reason)
    setTimeout(resolve, TIMEOUT, 'NO_ANSWER')
  })
  await new Promise((resolve) => setTimeout(resolve, REST))
  for (const url of relays) carrier.detach(url)
  return { failed, ref }
}
