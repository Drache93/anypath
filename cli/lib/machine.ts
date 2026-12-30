import EventEmitter from 'bare-events'
import { withSource } from 'anypath/source'
import OverNostr from './over-nostr.ts'
import OverNtfy from './over-ntfy.ts'
import Problem from './problem.ts'
import type { Outgoing } from 'anypath'
import type { InboxState } from './home.ts'
import type Home from './home.ts'
import type { Person } from './home.ts'
import type { Over } from './over.ts'
import type { Net } from './types.ts'

// How far apart two clocks may be, ours and the server's or a person's.
export const APART = 2 * 60_000
// A message nobody took or refused in this long failed.
const ANSWER = 35_000

// This machine, on ntfy or Nostr as it was set up: its inbox followed, and
// messages to the people it's linked with.
//
// Events: message (Incoming), update, log (text).
export default class Machine extends EventEmitter {
  home: Home
  over: Over
  now: () => number

  _problem: string | null

  // `follow`: read the inbox too, from where `state` stopped, or from now.
  constructor(
    home: Home,
    net: Net,
    opts: {
      now?: () => number
      follow?: boolean
      linking?: boolean
      state?: InboxState
      through?: string
    } = {}
  ) {
    super()

    const config = home.config()!
    this.home = home
    this.now = opts.now ?? Date.now
    this._problem = null

    net.on('problem', (text: any) => {
      this._problem = text
    })
    const over = {
      now: this.now,
      follow: opts.follow === true,
      linking: opts.linking === true,
      state: opts.state,
      through: opts.through
    }
    this.over =
      'relays' in config
        ? new OverNostr(home, config, net, over)
        : new OverNtfy(home, config, net, over)
    this.over.on('message', (msg) => this.emit('message', msg))
    this.over.on('update', () => {
      if (this.live) this._problem = null
      this.emit('update')
    })
    this.over.on('log', (text) => {
      const why = this.live || this._problem === null ? '' : ': ' + this._problem
      this.emit('log', text + why)
    })
  }

  get live(): boolean {
    return this.over.carrier.live()
  }

  // Once the inbox is followed, so nothing from here on is missed.
  open(timeout = 20_000): Promise<void> {
    return this._until(() => this.over.ready, "Can't read from ", timeout)
  }

  // Whether our clock is too far from the server's to tell how old a message
  // is: a small computer's can start hours behind after a power cut.
  async clockOff(): Promise<boolean> {
    return Math.abs(await this.over.skew()) > APART
  }

  // Null once the server has it, else why not, in words.
  send(person: Person, text: string, source?: string): Promise<string | null> {
    return this.say(person, from(source, text))
  }

  // The same, with what goes beside the text. `going` is given the id they get
  // it by as it goes, before anyone has said it's there.
  async say(
    person: Person,
    out: Pick<Outgoing, 'text' | 'answering' | 'choices' | 'source' | 'data'>,
    going: (id: string) => void = () => {}
  ): Promise<string | null> {
    try {
      await this._until(() => this.over.sends, "couldn't connect to ", 20_000)
    } catch (err: any) {
      return err.message
    }
    const { carrier } = this.over
    const peer = { channel: false, addresses: { [carrier.name]: [person.key] } }
    // The text starts with the source, so with no room for it beside that too,
    // it's left out.
    const room = out.source === undefined || this.over.fits(person.key, out.text, out)
    const beside = room ? {} : { source: undefined }
    const sent = carrier.send(peer, { ...out, ...beside, written: this.now() })
    if (sent.ref !== undefined) going(sent.ref)
    if (sent.state === 'sending') {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          carrier.off('sent', onsent)
          resolve()
        }
        const onsent = (s: any) => {
          if (s === sent) done()
        }
        const timer = setTimeout(done, ANSWER)
        carrier.on('sent', onsent)
      })
    }
    if (sent.state === 'sending') return 'no answer from ' + this.over.where
    if (sent.state !== 'failed') return null
    return sent.reason === 'TOO_LONG'
      ? 'it is too long for one message'
      : this.over.why(sent.reason!)
  }

  // As much of the start of `text` as fits in one message.
  cut(person: Person, text: string): string {
    if (this.over.fits(person.key, text)) return text
    const letters = [...text]
    let low = 0
    let high = Math.min(letters.length, this.over.carrier.caps.text)
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      const fits = this.over.fits(person.key, letters.slice(0, middle).join('') + '…')
      if (fits) low = middle
      else high = middle - 1
    }
    return letters.slice(0, low).join('') + '…'
  }

  close(): void {
    this.over.close()
  }

  async _until(ready: () => boolean, problem: string, timeout: number): Promise<void> {
    if (ready()) return
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        this.off('update', onupdate)
        this.over.off('reading', onreading)
      }
      const onupdate = () => {
        if (!ready()) return
        done()
        resolve()
      }
      const late = () => {
        done()
        const why = this._problem === null ? '' : ': ' + this._problem
        reject(new Problem(problem + this.over.where + why))
      }
      let timer = setTimeout(late, timeout)
      // Only as long as nothing comes.
      const onreading = () => {
        clearTimeout(timer)
        timer = setTimeout(late, timeout)
      }
      this.on('update', onupdate)
      this.over.on('reading', onreading)
    })
  }
}

// A message, saying what on this machine it's from if that was given.
export function from(source: string | undefined, text: string): Pick<Outgoing, 'text' | 'source'> {
  return source === undefined ? { text } : { text: withSource(text, source), source }
}
