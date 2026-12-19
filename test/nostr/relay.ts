import ws from 'bare-ws'
import * as pure from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'

// The smallest relay the spike needs: NIP-01 EVENT, REQ and CLOSE, with
// NIP-42 auth required before anyone reads a gift wrap, and only their own.
export default class Relay {
  server: any
  port: number
  url: string
  events: Event[]

  constructor() {
    this.server = null
    this.port = 0
    this.url = ''
    this.events = []
  }

  listen(): Promise<void> {
    return new Promise((resolve) => {
      this.server = new ws.Server({ port: 0, host: '127.0.0.1' }, (socket: any) =>
        this._onsocket(socket)
      )
      this.server.on('listening', () => {
        this.port = this.server.address().port
        this.url = 'ws://127.0.0.1:' + this.port
        resolve()
      })
    })
  }

  close(): void {
    this.server.close()
  }

  _onsocket(socket: any): void {
    const challenge = Math.random().toString(36).slice(2)
    let authed: string | null = null
    const send = (msg: unknown) => socket.write(JSON.stringify(msg))

    send(['AUTH', challenge])

    socket.on('data', (data: Uint8Array) => {
      const [type, ...rest] = JSON.parse(new TextDecoder().decode(data))

      if (type === 'AUTH') {
        const event = rest[0] as Event
        const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1]
        const ok =
          event.kind === 22242 &&
          pure.verifyEvent(event) &&
          tag('challenge') === challenge &&
          tag('relay') === this.url
        if (ok) authed = event.pubkey
        send(['OK', event.id, ok, ok ? '' : 'auth-required: bad auth'])
        return
      }

      if (type === 'EVENT') {
        const event = rest[0] as Event
        const ok = pure.verifyEvent(event)
        if (ok) this.events.push(event)
        send(['OK', event.id, ok, ok ? '' : 'invalid: bad signature'])
        return
      }

      if (type === 'REQ') {
        const [id, filter] = rest as [string, Filter]
        const wraps = filter.kinds?.includes(1059)
        if (wraps && (authed === null || !filter['#p']?.every((p: string) => p === authed))) {
          send(['CLOSED', id, 'auth-required: gift wraps are for their recipient'])
          return
        }
        for (const event of this.events) {
          if (matches(event, filter)) send(['EVENT', id, event])
        }
        send(['EOSE', id])
      }
    })
  }
}

function matches(event: Event, filter: Filter): boolean {
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false
  const p = filter['#p']
  if (p && !event.tags.some((t) => t[0] === 'p' && p.includes(t[1]))) return false
  return true
}
