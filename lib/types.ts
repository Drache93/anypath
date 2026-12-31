import type EventEmitter from 'bare-events'

// Whether a carrier is up: a Link's states, plus the two ble-swarm adds for
// a device without the hardware or without permission.
export type CarrierState =
  'unsupported' | 'unauthorized' | 'off' | 'connecting' | 'on' | 'waiting' | 'failed'

// Whether a carrier can get something to a peer: `now` it was heard or is
// connected, `maybe` it might, `no` it can't.
export type Reach = 'now' | 'maybe' | 'no'

// What a carrier can do. Fixed once it's configured.
export interface Caps {
  // Most bytes in one message, 0 if it carries none.
  text: number
  // Can address one person.
  direct: boolean
  // Can send to a channel or a room.
  broadcast: boolean
  // Hands out connections for replication.
  replicate: boolean
  // Practical largest payload in bytes.
  files: number
  // Most bytes of a file sent as a message (`Outgoing.file`); absent where a
  // message can't be one.
  attached?: number
  // `native`: the network has them. `text`: sent as a written line.
  reactions: 'native' | 'text' | null
  replies: 'native' | 'text' | null
  receipts: 'delivered' | 'relayed' | null
  // Typical bytes per second.
  throughput: number
  range: 'internet' | 'radio' | 'room'
  // Encrypted end to end.
  private: boolean
  // What a message's `proof` can show about who sent it: `key`, signed or
  // encrypted by a key only they hold; `server`, the server names the
  // account; null, nothing (anyone can use the name).
  proves: 'key' | 'server' | null
  // Carries `data` for the app alongside messages, unseen by chat clients.
  data: boolean
}

// Someone, or a channel, as each carrier addresses them: carrier name to
// addresses, best first. The app owns who's who; a carrier reads only its own.
export interface Peer {
  channel: boolean
  addresses: Record<string, string[]>
}

export interface Outgoing {
  text: string
  // Sent as `/me` does, where the carrier has it: what was done.
  action?: string
  // The message it answers, by that carrier's own id for it, where replies
  // and reactions are `native`: a reply, or a reaction with `text` the
  // emoji. Other carriers leave it out, so there the app writes what's
  // answered into `text`.
  answers?: { id: number; reaction?: boolean }
  // The message it answers, by the name both ends know it by (`Sent.ref`,
  // `Incoming.id`), sent beside the text on Nostr, private ntfy and in a log.
  // The text still says it too, for whoever reads only that.
  answering?: string
  // The answers it takes, for an app to show as buttons, sent beside the text
  // on Nostr and private ntfy: up to 8, short, or none go (lib/choices.ts).
  // The text says them too.
  choices?: string[]
  // What on this end it's from, where that sends for several things (a
  // program, a job), sent beside the text on Nostr and private ntfy: a few
  // words, or it doesn't go (lib/source.ts). The text says it too.
  source?: string
  // When it was written (ms), where that isn't now: one that waited, or is
  // sent again. On Nostr it's then the same message, with the same id, for
  // whoever gets both.
  written?: number
  // A photo, a recording or any other file, sent instead of `text`, on a
  // carrier that takes one so, up to its `caps.attached` (lib/bitchat.ts).
  file?: { name: string; type: string; data: Uint8Array }
  // For the app, not a person: sent instead of `text` by carriers whose
  // caps say `data`, and passed over by chat clients.
  data?: Data
}

// Something an app says to itself on another device: a type it names, and
// a body only it reads.
export interface Data {
  type: string
  body: string
}

export type SentState = 'sending' | 'sent' | 'relayed' | 'delivered' | 'failed'

// One message handed to a carrier, and what became of it. The carrier
// updates it and emits `sent` with it as it changes.
export interface Sent {
  // The carrier's own id for it (a LoRa packet ID), or 0.
  id: number
  // Null when no carrier was on to take it.
  via: string | null
  state: SentState
  reason: string | null
  // The exact address it went to.
  address: string | null
  // How a reaction or reply went: as the network has them, or as text.
  as: 'native' | 'text'
  // The other carriers that could take it, best first, for a retry the
  // user chooses.
  next: string[]
  // The message's own id where the network names one, the same the
  // recipient gets as `Incoming.id`: Nostr's rumor id, which private ntfy has
  // too, or once it's written the log and index (lib/log.ts).
  ref?: string
  // The kind of link it first went over from here, as the app named it, on
  // a carrier that takes several (lib/log.ts): with two up, another may get
  // it there first. Absent until it goes, or when that isn't known.
  link?: string
}

// A message that came in over a carrier.
export interface Incoming {
  via: string
  // Who sent it, as that carrier addresses them.
  from: string
  text: string
  action?: string
  // Data for the app, with empty `text`: see `Outgoing.data`.
  data?: Data
  // Where it was sent: a channel, or our own address for a direct message.
  // Carriers that can tell say so.
  to?: string
  direct?: boolean
  // The name they gave, where the carrier carries one.
  name?: string
  // When it was said, if not just now: set when it comes from another
  // device's history (lib/history.ts).
  at?: number
  // When its sender says they wrote it, where a carrier knows: Nostr's
  // date signed inside the seal. Never later than when it came in.
  written?: number
  // The same date as its sender signed it, even if later than now, for an app
  // that acts only on what was just said. Nostr's.
  signed?: number
  // The carrier's own name for it, the same however often it arrives,
  // where it has one (lib/log.ts: the log and index).
  id?: string
  // The message it answers, by its own such name, as its sender says: only a
  // claim, and it may be one never seen here.
  answering?: string
  // The file it is, with empty `text`: see `Outgoing.file`. Its name and type
  // are its sender's word, so look at what it holds before opening it.
  file?: { name: string; type: string | null; data: Uint8Array }
  // The answers it takes, where it asks something: see `Outgoing.choices`.
  // Whoever answers sends one back as its text, `answering` this.
  choices?: string[]
  // What on their end it's from: see `Outgoing.source`. Only their word.
  source?: string
  // The kind of link that brought it, as the app named it, on a carrier
  // that takes several (lib/log.ts). Absent when that isn't known.
  link?: string
  // Said before we were listening, and passed on now: what a relay replays
  // from the last hour when a channel is followed, or held for us on Nostr
  // while we weren't connected.
  old?: boolean
  // On Nostr, the relay the first copy came from.
  relay?: string
  // On Nostr, that it was written with Bitchat, or to be read by it: who they
  // say they are on its mesh, as `meshId` (lib/bitchat.ts) has it for a key
  // there. Said by the Nostr key that `proof` names, so where that mesh key
  // named this Nostr key too (`route`), they're one person's. Made up in what
  // an app with this library sends.
  bitchat?: string
  // What proved who sent it, where something did: the key that signed it or
  // that only the sender could write with, or the account the server says
  // sent it. Absent when the carrier can't tell: the name is only a claim.
  proof?: Proof
  // On ntfy, the alert as its sender laid it out. `text` has its title and
  // words together, for an app that shows only that.
  alert?: Alert
}

// What an ntfy message carries besides its words, each only if it was sent.
// Anyone who can post to the topic wrote all of it, addresses included.
export interface Alert {
  title?: string
  // Its words, without the title.
  body: string
  // 1 (least) to 5 (urgent). 3, ntfy's default, is left out.
  priority?: number
  // Words, or ntfy's names for emoji (`warning`).
  tags?: string[]
  // Where a tap on it should go: any kind of address.
  click?: string
  // Kept on the server, or anywhere else.
  file?: { name: string; url: string; type: string | null }
  // How many buttons it has. What they'd do isn't passed on: some make web
  // requests from the reader's own network.
  buttons?: number
}

export interface Proof {
  kind: 'key' | 'server'
  // A key in hex, or an account name.
  key: string
}

// Someone a carrier can see right now, or saw lately.
export interface Seen {
  carrier: string
  address: string
  name: string | null
  // Milliseconds since last heard, or Infinity if only known.
  since: number
  reach: Reach
  // What the carrier knows besides: signal and hops on LoRa, channels and
  // network on IRC.
  detail: Record<string, unknown>
}

// One carrier: a way to reach people. Events: update (state, caps or peers
// changed), sent (Sent), message (Incoming), and for a carrier that
// replicates, connection (conn, { via, caps }).
export interface Carrier extends EventEmitter {
  readonly name: string
  readonly state: CarrierState
  readonly caps: Caps
  // Can it reach anyone at all now? The fallback route when no peer is named.
  live(): boolean
  reaches(peer: Peer): Reach
  send(peer: Peer, out: Outgoing): Sent
  peers(): Seen[]
  // A question for the network the carrier is on, where it has any: IRC
  // answers `whois`. Never rejects: what went wrong is in the answer.
  query?(name: string, arg: string): Promise<Answer>
}

// An answer to a query: the network's, or why there's none, as a reason
// like a failed send's.
export type Answer = { ok: true; value: unknown } | { ok: false; reason: string }

// The slice of a bare-meshtastic Client the LoRa carrier uses.
export interface Radio extends EventEmitter {
  // Our own node ID, like '!e2f4a910'.
  readonly id: string
  // The radio's node list, once synced: nodes it has heard of.
  readonly nodes?: Map<number, { user: unknown }>
  send(
    text: string,
    opts?: {
      to?: number
      id?: number
      wantAck?: boolean
      channel?: number
      // The packet it answers: a reply, or an emoji on it.
      reply?: { id: number; emoji?: boolean }
    }
  ): boolean
}

export interface RadioMessage {
  from: string
  name: string
  text: string
  snr: number
  rssi: number
  hops: number
  direct: boolean
  // Its packet's id, the radio's channel it came on, and the packet it
  // answers (`emoji`: as a reaction), from a client that says.
  id?: number
  channel?: number
  reply?: number | null
  emoji?: boolean
}

export interface RadioAck {
  id: number
  delivered: boolean
  reason: string
}

// When each LoRa node was last heard, and whether any was heard lately.
export interface Heard {
  // Milliseconds since `node` was heard, or `Infinity` if never.
  since(node: string): number
  // Any node heard inside the window.
  any(): boolean
  // When each node was last heard, as times.
  toJSON(): Record<string, number>
}

// The slice of an IRC client the IRC carrier uses. Events: ready,
// names (channel, nicks), join ({ nick, channel }), part ({ nick, channel }),
// quit ({ nick }), rename ({ from, to }), message (IrcMessage), close, and
// whois (nick, info or null for no such nick), the answer to `whois`.
export interface Irc extends EventEmitter {
  readonly ready: boolean
  readonly nick: string
  privmsg(target: string, text: string): void
  action(target: string, text: string): void
  whois?(nick: string): void
  // Ask for the server's channels: one `channels` event with them all.
  list?(): void
}

// A channel as the server lists it.
export interface Listed {
  name: string
  users: number
  topic: string
}

export interface IrcMessage {
  from: string
  to: string
  text: string
  // The account the server says sent it, if it says: only ever from the
  // server's own `account` tag (IRCv3 account-tag), never a client tag or the
  // text. Accounts are per server, and a bridge's nicks may share one, so
  // an app keeps the server with the account and compares the account,
  // never the nick.
  account?: string
  direct: boolean
}
