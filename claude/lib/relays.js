import EventEmitter from 'events'
import NostrCarrier from 'anypath/nostr'

// With one relay connected, how long the others get.
const GRACE = 3000
const TIMEOUT = 20_000

// A carrier on these relays, once each is connected or has had its chance:
// null if none is. `onmessage` is told what they hold for us.
export default async function connect(secret, urls, opts, onmessage = () => {}) {
  // Attached twice, a relay's first socket is closed and looks failed.
  const relays = [...new Set(urls)]
  const carrier = new NostrCarrier(secret, opts)
  carrier.on('message', onmessage)
  let late = null
  const settled = new Promise((resolve) => {
    const failed = new Set()
    let grace = null
    const look = () => {
      if (relays.every((url) => failed.has(url) || carrier.up(url))) return resolve()
      if (carrier.live()) grace ??= setTimeout(resolve, GRACE)
    }
    carrier.on('update', look)
    carrier.on('refused', (url) => carrier.detach(url))
    for (const url of relays) {
      const socket = new Wire(url)
      socket.on('close', () => {
        failed.add(url)
        look()
      })
      carrier.attach(url, socket)
    }
    late = setTimeout(resolve, TIMEOUT)
  })
  await settled
  clearTimeout(late)
  if (carrier.live()) return carrier
  for (const url of relays) carrier.detach(url)
  return null
}

// A WebSocket with the few methods the carrier uses. What's written before
// it opens waits for that.
class Wire extends EventEmitter {
  constructor(url) {
    super()
    this._early = []
    this._ws = new WebSocket(url)
    this._ws.onopen = () => {
      for (const frame of this._early) this._ws.send(frame)
      this._early = null
    }
    this._ws.onmessage = ({ data }) => this.emit('data', data)
    // Always followed by a close.
    this._ws.onerror = () => {}
    this._ws.onclose = () => this.emit('close')
  }

  write(frame) {
    if (this._early !== null) this._early.push(frame)
    else this._ws.send(frame)
  }

  end() {
    this._ws.close()
  }
}
