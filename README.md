<p align="center">
  <img src="assets/logo.svg" width="112" alt="anypath">
</p>

<h1 align="center">anypath</h1>

<p align="center">
  Message people, not networks.<br>
  Trusted, private messaging over whatever path is up: LoRa, Bluetooth, Nostr, IRC, the internet, sound, or anything else you wire in.
</p>

<p align="center">
  <a href="https://github.com/Drache93/anypath/actions/workflows/integrate.yml"><img src="https://github.com/Drache93/anypath/actions/workflows/integrate.yml/badge.svg" alt="Integrate"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0"></a>
  <img src="https://img.shields.io/badge/runs%20on-Bare-0f172a" alt="Runs on Bare">
</p>

<p align="center">
  <a href="#why">Why</a> ·
  <a href="#carriers">Carriers</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#security-and-trust">Security and trust</a> ·
  <a href="#api">API</a> ·
  <a href="#where-its-going">Where it's going</a>
</p>

anypath is a library for mesh and off-grid messaging clients. You hand it every way the device has of reaching someone (a Meshtastic radio, Nostr relays, an IRC connection, a Hyperswarm, a Bluetooth swarm, a speaker and a microphone) and it tells you which of them are up, what each can carry, who each reaches right now, and which one to use for a message. One person, one conversation, whichever path carried each line.

```
npm install github:Drache93/anypath
```

## Why

Most mesh clients are built around one network. The Meshtastic app talks to your radio, an IRC client talks to the bridge, Bitchat talks to its own Bluetooth mesh, and a Nostr client talks to relays, so the same mate ends up spread across four apps and you're the one working out which of them will actually get a message to them today. When you walk out of range of the nearest node, the radio app can only tell you the message failed.

A client should do that work for you. The radio is the best path when it works, since it needs no internet and no phone signal, but it often doesn't: you're out of range, or the channel's too busy to carry your message. Most of the time there's another way through, and anypath is the piece that knows about all of them at once.

It's built on a few rules that I think every mesh client should follow, and that are easy to get wrong when you bolt a second network onto a radio app:

- **One message goes one way.** anypath never sends the same message over two paths. Bridges already copy LoRa onto IRC and back, so sending both ways means everyone on a stock client sees it twice, and it burns airtime the whole mesh shares.
- **It never falls back behind your back.** If a radio message isn't delivered, `send` says so and lists the other ways in `next`; retrying over IRC or Nostr is the user's choice, because they know whether it was urgent and the library doesn't.
- **It knows before it sends.** Every carrier says how many bytes it takes, whether it can address one person, whether it gets receipts and whether it's encrypted, so a client can show what will work before the user hits send, and something too long fails at once with `TOO_LONG` instead of being chopped up on air.
- **On the networks people already use, nobody else has to install anything.** LoRa, IRC, Nostr, Bitchat places and ntfy topics each speak that network's own protocol, so the people you write to keep their stock Meshtastic app, IRC client or Nostr app.
- **Private talk on private paths.** Public channels are for finding people and local news; anything meant for one person goes on a path that's encrypted end to end. See [Security and trust](#security-and-trust).

<p align="center">
  <img src="assets/diagram.svg" width="820" alt="Your app talks to anypath, which talks to LoRa, Bluetooth, sound, Hyperswarm, Nostr, IRC, Bitchat places and ntfy">
</p>

It doesn't touch hardware or sockets itself. The app connects the radio, the IRC client or the swarm, however it likes, and hands it to a carrier, which is why the whole thing tests with fakes and runs the same on a phone and a desktop.

## Carriers

| Carrier               | Reaches                                    | Text in one message | Receipts                                 | Encrypted end to end                            |
| --------------------- | ------------------------------------------ | ------------------- | ---------------------------------------- | ----------------------------------------------- |
| **LoRa** (Meshtastic) | Nodes the radio has heard in the window    | 200 B               | `delivered` (DM), `relayed` (channel)    | DMs on firmware 2.5+; channels use a shared key |
| **IRC**               | Anyone with a nick, mesh users via bridges | 400 B               | none, ends `sent`                        | no                                              |
| **Hyperswarm**        | Peers online, by public key                | 64 KB, files too    | `delivered`                              | yes                                             |
| **Bluetooth**         | Peers in the room, over ble-swarm          | 4 KB, files to 1 MB | `delivered`                              | yes                                             |
| **Sound**             | Whoever is listening in the room           | 1 KB, or 64 B Morse | none, ends `sent`                        | no                                              |
| **Nostr**             | Anyone with a Nostr key, via relays        | 16 KB               | none, ends `sent` once a relay has it    | yes, NIP-17 gift wraps                          |
| **ntfy**              | Topics you follow, on any ntfy server      | 4 KB                | none, ends `sent` once the server has it | no, the server reads it                         |
| **ntfy, private**     | Ends you know, by topic or phone push      | 2 KB, 1 KB to topic | none, ends `sent` once the server has it | yes, sealed and signed as on Nostr              |
| **Geo** (Bitchat)     | Everyone in a geohash cell, via relays     | 2 KB                | none, ends `sent` once a relay has it    | no, public to the cell                          |
| **Bitchat**           | Bitchat's apps close by, over Bluetooth    | 4 KB, files 109 KB  | `delivered` in private, else ends `sent` | private messages yes, the chat near you no      |
| **Log**               | Everyone in the conversation, via any link | 4 KB                | `relayed`, then `delivered`              | yes, each log has its own key                   |

The numbers come from each carrier's `caps`, and the Bluetooth and sound ones are guesses until they're measured between two real phones.

- **LoRa** works through a [bare-meshtastic](https://github.com/holepunchto/bare-meshtastic) `Client`. A node counts as reachable while any packet has been heard from the mesh in the window (a message, a position, telemetry), so nodes count as heard even when nobody's talking. Signal and hop count show up in `peers()`.
- **IRC** works through any client with the small `Irc` shape in `lib/types.ts`. Bridges that put mesh users on IRC as `name|mt` (Meshtastic), `name|mc` (MeshCore) or `name|bc` (Bitchat) are recognised, and the network shows in each peer's `detail`, so a DM to a node over IRC is just a message to that nick.
- **Hyperswarm** and **Bluetooth** are both `StreamCarrier`s: messages on their own protomux channel, each answered when it arrives, and every connection also handed to the app for replication (a Corestore, a drive, an Autobase).
- **Nostr** sends standard NIP-17 direct messages, so any Nostr client can read them, and relays hold them for people who are offline. The app opens each relay's WebSocket ([bare-ws](https://github.com/holepunchto/bare-ws) on Bare) and hands it over; the carrier answers the relay's auth challenge, subscribes to messages for us and publishes to every relay that's on. Incoming wraps are checked before they're read: size, the wrap's own signature, and that the seal and the message name the same author. Strangers get a few messages a minute; contacts aren't limited.
- **ntfy** follows topics on any [ntfy](https://ntfy.sh) server, yours or ntfy.sh, so one app catches them instead of a separate ntfy app. A topic is a channel, addressed by its URL. The app gives the carrier two functions: open a WebSocket to a URL, and publish text to a topic over HTTPS (adding auth if the server wants it). The carrier keeps one subscription per server for all its topics, asks for what it missed when the app reconnects it, and doesn't hear its own messages back. What an alert carries besides its words (title, priority, tags, link, attachment, how many buttons) comes as `alert`, with `text` still holding title and words together.
- **Private ntfy** carries messages between two ends that hold each other's keys, through any ntfy server, which can read none of it. A message is sealed to its reader and signed by its writer (NIP-59, as on Nostr, with no relay), then posted to a topic the reader follows, inside a wrap that names neither, or pushed to the reader's own push app (Web Push, as UnifiedPush takes it), which can wake a phone whose app is closed. `anypath/ways` has what two ends show each other to begin: an invite as a link, and a sealed hello with how to be reached, over ntfy or by the Nostr relays it reads.
- **Geo** is Bitchat's location channels: public chat in a geohash cell (`sx8dc`, about a town) over Nostr, so ekho users and Bitchat users in the same place talk in one channel. A cell is a channel, addressed by its geohash. Messages and presence are ephemeral events, passed on by relays and not kept, so there's no history. Each cell has its own key, derived from one seed, so what you say in one cell can't be tied to another cell or to your Nostr key. Bitchat listens on the five relays nearest a cell from its published list; `anypath/geohash` reads that list and picks the same five, so the app can attach them. Presence goes only to region, province and city cells, never smaller ones, which would say where you are. Each key gets ten messages a minute and each cell a few hundred; the rest are dropped. Keys cost nothing, so the cell's limit is what really bounds a flood; the key's keeps one key from using it all. Some relays keep these events anyway: what one replays from before we asked comes in marked `old`.
- **Bitchat** speaks what [Bitchat](https://github.com/permissionlesstech/bitchat)'s apps speak on their Bluetooth mesh, so someone who has only Bitchat and an app built on this can talk. It has the one public chat everyone near is in (addressed `nearby`), private messages with word that they arrived, and photos, recordings and files either way. Each phone passes on what it hears, so it reaches people no single link does, and what was said while you were out of range, up to six hours back, comes from whoever you meet, marked `old`. The app finds the phones and hands each connection over; the carrier opens no radio. Where a platform doesn't say which phone wrote to it, one link with `shared` stands for all of them: added once the first can receive, closed when the last goes, and emitting `joined` as each of the others comes. Someone is addressed by their Bitchat key. What they say in private is proven theirs by it (`proof`); what they say to everyone is only once they've shown, in an encrypted session, which key they sign with.
- **Log** carries a conversation as a set of Hypercores, one written by each device in it: two people, someone's several devices, or a room of many. Every device in the conversation follows all of them, and every connection the app hands over replicates them, Bluetooth now, Hyperswarm too. So any two devices of the conversation that come close bring each other up to date with everything either has seen: messages spread through a room, or across your devices in passing, with nobody outside the conversation needed. A message written while apart waits and goes when someone is near. Each device answers what it read with an entry of its own, so `delivered` comes back however the logs travelled. Each log is encrypted with its own key, handed to the others by a private path (in person, say).
- **Sound** goes through [wave-replicator](https://github.com/holepunchto/wave-replicator): an inaudible broadcast, Morse that people can hear, or small cores replicated over the air. Nobody knows who's listening, so it only ever reaches a room, and only `maybe`.

For a machine with no screen, [`cli/`](cli/README.md) is a command built on that: `anypath send`, `ask`, `read` and `listen`.

Beside the carriers, `anypath/rooms` keeps small sealed records, up to 16 KB each, for everyone who holds a room's secret:

```js
import Rooms from 'anypath/rooms'
import RoomRelays from 'anypath/rooms/nostr'
import RoomLinks from 'anypath/rooms/link'

// author: your Nostr secret key. shared: slots anyone in a room may replace.
// own: the slots each person may have of their own; any, if not given.
// state: what toJSON() gave last run.
const rooms = new Rooms(author, { shared: ['picture'], own: ['profile'], state })
rooms.on('record', (id, { slot, data, author, shared, at }) => {})
rooms.follow('home', secret) // 32 bytes everyone in the room has
rooms.put('home', 'picture', data, { shared: true }) // for everyone
rooms.put('home', 'profile', data) // only you may

const relays = new RoomRelays(rooms)
relays.attach(url, socket) // a relay's WebSocket, which the app closes
setInterval(() => relays.check(), 60_000)

const links = new RoomLinks(rooms, (id) => secret)
swarm.on('connection', (conn) => links.add(conn))
swarm.join(rooms.topic(secret))
```

A room keeps 256 records, 8 from each author, and past that the oldest goes. An app that needs more, such as someone's own notes on their own devices, says so with `most` and `each`, the same for everyone in the room. With `trusted: true` the signatures in `state` aren't checked again, for state only your app can have written, never what another device sent: with thousands of records it saves seconds at the start. With `steady: true` your saved records keep their dates even if the clock is behind at the start, so an older copy on a relay never wins over a change not sent yet; one dated ahead by a wrong clock then waits for its date to be taken. Save what `RoomRelays` gives as `toJSON()` too, together with the rooms' own, and hand it back as `state` once the rooms are followed: otherwise each start asks every relay for everything. Many records put at once are dated a few seconds ahead, twenty to a second, so that a relay's answers can be read to the end.

Either path is enough. Relays hold records for people who are never online together; links need no relay. Records travel as they were signed, so everyone settles on the same newest one whichever way it came. Without the secret a record is one unknown key with sealed data, and a link shows only that some room is there. Each record is signed by its author, and nobody else in the room can change it, replay an old one or pass it off as from another room. Anyone who ever had the secret can read what's shared under it, and can push a record off a relay with junk dated later; its author's device puts it back, and links still carry it.

## Usage

```js
import AnyPath from 'anypath'
import LoraCarrier from 'anypath/lora'
import IrcCarrier from 'anypath/irc'

const lora = new LoraCarrier(heard)
const irc = new IrcCarrier()
const paths = new AnyPath([lora, irc], { prefer: ['lora', 'irc'] })

lora.attach(radio) // a bare-meshtastic Client, once connected
irc.attach(client) // an IRC client, once connecting

const ana = { channel: false, addresses: { lora: ['!a7c3e91f'], irc: ['ana'] } }

paths.options(ana) // [{ carrier: 'lora', reach: 'now', caps }, { carrier: 'irc', ... }]

const sent = paths.send(ana, { text: 'on the ridge, back by six' })
sent.via // 'lora'
sent.next // ['irc']: what the user can pick if it fails

paths.on('sent', (sent) => {}) // a LoRa ack came back: delivered, relayed or failed
paths.on('message', (msg) => {}) // { via, from, to, direct, text, proof }
paths.peers() // everyone any carrier sees, one entry per someone
```

A `Peer` is just a map from carrier name to that person's addresses on it. The app owns who's who (its contacts), and each carrier only ever reads its own addresses, so adding a carrier never changes how contacts are stored.

## Security and trust

The goal is messaging you can trust over whatever path is available, and private by default. Where that stands today:

- **What's encrypted.** Hyperswarm and Bluetooth are Noise streams, end to end. Nostr direct messages and private ntfy are sealed to their reader: a Nostr relay sees who a message is for, but not who wrote it or what it says, and an ntfy server only that something was sent. Each log has a key of its own. LoRa direct messages are encrypted between radios by Meshtastic firmware 2.5 and later. LoRa channel text is readable by anyone with the channel key, IRC by the server and any bridge, an ntfy topic by its server, and a Bitchat place by everyone, so every carrier says so in `caps.private` and the app can show it next to the send button.
- **Who sent it.** Encryption says who can read a message, not who wrote it. Each incoming message carries `proof` when something proved its sender: `{ kind: 'key', key }` when it's signed by a key only they hold (a Nostr seal), came over a Noise stream from that key, or sits in a log only their device writes; `{ kind: 'server', key: account }` when an IRC server names the account. With no `proof`, the sender's name is only a claim: an IRC nick, a radio's name, or anything a bridge relays. `caps.proves` says which a carrier can give. Matching a key to a person is the app's job: it should trust a key it got from them in person, not one a path handed it. A log's proof is the key of the log their device writes, to match against the log keys the app was handed (your own devices' logs carry none). A stream's proof is the key at the far end of that connection, which on Bluetooth may be a key new each session rather than anyone's identity. An IRC account is only unique on its server, and a bridge's nicks may all share one: keep the server with it.
- **Replies say what they answer, each path its own way.** Over LoRa `answers` names the packet. On Nostr, private ntfy and in a log, `answering` names the message by the `id` it came in with, or the `ref` ours was sent with, and comes in as `Incoming.answering`: on Nostr and private ntfy it's the `e` tag chat clients use (another path's name is left out there), in a log a field after the others that older readers skip. It's the sender's word, and may name a message never seen here. The text still says it too, for whoever reads only that, as it must on IRC, which has nothing else: `anypath/replies` writes that form, `↩️ "mirco: and the…": 👍`, and reads it back (`prefix`, `read`, `answer`, `words`, `unquoted`). Which message two quoted words mean, and showing it, is the app's.
- **A question can carry its answers.** Send `choices: ['yes', 'no']` with a question on Nostr or private ntfy and it comes in as `Incoming.choices`, for an app to show as buttons; the answer goes back as plain text with `answering` naming the question. Up to 8, each one line of at most 40 characters and no two alike, or none are sent. The text should say them too, for apps that read only that: `withChoices(text, choices)` in `anypath/choices` writes it, and `question(text, choices)` takes that line off again.
- **A message can say what it's from.** Where one end sends for several things, such as a computer with a build and a backup, `source: 'build'` goes beside the text on Nostr and private ntfy and comes in as `Incoming.source`: one line of at most 40 characters, or it isn't sent. It's the sender's word, about something on their own end, and proves nothing more than the message does. The text should say it too, for apps that read only that: `withSource(text, source)` in `anypath/source` writes it, and `withoutSource(text, source)` takes it off again.
- **Mentions are text, written as each path has them.** `anypath/mentions` writes one, `write({ node, nick, name }, carrier)`: over LoRa `@!0e8666a6`, as Meshtastic's app does; on IRC and in Bitchat's places `@nick`, which their clients notice; `@[name]` for someone from MeshCore, or where only a name is known. `read(text, known)` splits a text into plain runs and mentions. The first and last form are read wherever they appear, so any app or script that writes them shows as a mention; a bare `@nick` only when `known` says it's someone, as anything can follow an `@`. Who is meant is the app's.
- **Data for the app.** Where `caps.data` is set (Nostr, private ntfy, the log carrier), `send(peer, { text: '', data: { type, body } })` carries something the app says to itself on another device, such as a person's new keys, with the same `proof` as a message. On Nostr it's sealed as application data (kind 30078, the type in its `d` tag), which chat clients pass over; in a log it follows an entry's other fields, so older readers see an answer only. A data message is only as trusted as its `proof`: act on it only when that key is one you already trust for that person. Its type must not be empty. Relays can deliver an old one again or out of order, so a body that replaces an earlier one should carry its own order (a rising number) and the app should ignore anything not newer than what it has. In a log, `delivered` means the entry was replicated to them, not that their app understood it.
- **Checked before it's read.** A message longer than a carrier carries is refused unread: the stream carriers hang up on that peer, as they do on anything that doesn't decode, and sound drops it. A stream message nobody answers in 30 s fails with `TIMEOUT` rather than hanging around forever.
- **A key per carrier.** Bluetooth should advertise its own key pair, never the one used on the DHT, so being near someone doesn't link you to your internet identity.

And the plan for the rest, which shapes how carriers are added:

- **Public channels stay public.** They're for discovery and local news, plaintext and filtered, where anyone nearby can read and join in. Private talk moves to private paths (Nostr DMs, LoRa DMs, or a private Meshtastic channel whose key only the group has). Encrypting for your contacts on a public channel is a last resort, offered only when no private path gets through, because it's noise to everyone else and costs airtime they share.
- **Contacts first.** A message from a contact, on any path, opens their conversation. A stranger's goes to a quiet requests pile until it's accepted, and getting there costs them something: proof of work on Nostr, having been heard nearby on LoRa or Bluetooth, or an introduction from one of your contacts. Carriers report what proof a message carries, and the app decides what's enough.
- **No single point of failure.** DMs go to more than one relay and are read from all of them, and when one path is swamped or down `next` still lists the others, so a flood on one network slows you down rather than cutting you off.

## API

#### `const paths = new AnyPath(carriers, opts = {})`

- `prefer`: carrier names, in the order to try them. Others come after, as passed.
- `disabled`: carriers to start turned off, such as sound in a meeting.
- `identify(carrier, address)`: which someone an address belongs to, or `null`. Groups `peers()`.

#### `paths.list()`

Every carrier: `{ name, state, live, enabled, caps, peers }`.

#### `paths.options(peer, { size, data, file })`

The carriers that could take a message of `size` bytes to `peer` (with `data`, those that carry data for the app), those reaching them `now` before those that `maybe` could, each in preferred order.

#### `paths.route()`

The first enabled carrier that is live, else the last enabled one, else `null`.

#### `paths.send(peer, { text, action, answers, answering, choices, source, file, data }, { via })`

Over `via`, or the best option, or the route. Returns a `Sent`: `{ id, via, state, reason, address, as, next, ref }`, `ref` being the network's own id for the message where it has one (Nostr, private ntfy). It never falls back by itself; `next` names the other options.

#### `paths.enable(name, on)`, `paths.enabled(name)`

Turn a carrier on or off without removing it.

#### `paths.add(carrier)`, `paths.remove(name)`, `paths.get(name)`

Carriers can come and go while it runs, such as another device's once it's linked. One added goes last, unless `prefer` names it.

#### `paths.peers()`

Everyone any carrier sees: `{ id, name, best, reach, since, via }`, most recently heard first. `via` holds each carrier's view, with its `detail` (signal and hops on LoRa, channels and network on IRC).

#### Events

- `update`: any carrier's state or peers changed.
- `sent`: a send changed state.
- `message`: a message came in: `via`, `from` and `text`, and where the carrier can tell, `to`, `direct`, `name`, `action`, `data`, `proof` (what proved who sent it), `id`, `answering` (the `id` of the one it answers), `choices` (the answers it takes), `source` (what on their end it's from), `at`, `written` (when its sender wrote it), `old`, `link` (the kind of connection it came over) and `relay`. `Incoming` in `lib/types.ts` says what each means.
- `connection (conn, { via, caps })`: a connection to replicate over, from every enabled carrier that replicates. What goes over it is the app's choice (`store.replicate(conn)`, an Autobase, a drive); `caps` says how fast it is.

### Delivery states

| Path                  | States                                                                       |
| --------------------- | ---------------------------------------------------------------------------- |
| LoRa direct           | `sending` → `delivered` or `failed`                                          |
| LoRa channel          | `sending` → `relayed` (another radio repeated it, nothing more) or `failed`  |
| IRC                   | `sent`, since IRC has no receipts                                            |
| Hyperswarm, Bluetooth | `sending` → `delivered` once the peer answers, or `failed` with `TIMEOUT`    |
| Sound                 | `sent` once it's played                                                      |
| Nostr                 | `sending` → `sent` once any relay takes it, or `failed` if every one refuses |
| ntfy, private         | `sending` → `sent` once the server takes it, or `failed`                     |
| Geo                   | the same as Nostr                                                            |
| Log                   | `sending` → `relayed` (another device has it) → `delivered` (one of theirs)  |

### Carrier constructors

- `LoraCarrier(heard)`: `heard` says when each node was last heard (`since`, `any`, `toJSON`). Reaches a node the radio knows while any node is heard in the window. Replies and reactions are Meshtastic's own: send with `answers: { id, reaction }`, the `id` of the packet answered, through a client whose `send` takes `reply` (one that doesn't sends the text alone). `answers` means nothing to another carrier, so a retry through `next` needs what's answered written into the text.
- `IrcCarrier()`: reaches anyone with a nick while logged in.
- `HyperswarmCarrier(swarm, { modes })`: reaches whoever is connected, by public key (hex).
- `BleCarrier(bt, { modes, pipe, maxReplicate })`: the same over ble-swarm. `pipe` sets the throughput it reports (`gatt` is slower than `l2cap`), `maxReplicate` (1 MB) the largest thing worth replicating.
- `WaveCarrier({ broadcast, morse, replicator }, { prefer })`: wave-replicator's `Broadcast`, `MorseBroadcast` and `WaveReplicator` on one `Air`, each optional. Text goes as a broadcast, or as Morse with `prefer: 'morse'` or no broadcast. The replicator's connections take small cores, 4 KB at most.

- `NostrCarrier(secret, { known, only, too, aside, strangerLimit, since, state })`: `secret` is the 32-byte Nostr key. `attach(url, socket)` and `detach(url)` add and drop relays; a socket is anything that writes text frames and emits `data` and `close`. `known(pub)` says who's a contact; anyone else gets `strangerLimit` (10) messages a minute. `since` (seconds) asks relays only for newer messages; `toJSON()` is what to save and hand back as `state`: the messages already taken, and how far each relay has been read, so one you couldn't reach for days still brings what it held. `only(pub)` names the relays that what you send someone may go to, or `null` for every one: two people can keep to a relay of their own, so no other sees when they write. While none of those is on `reaches` says `maybe` and `send` fails with `RELAY_OFFLINE`, never trying another; waiting and sending again is the app's. `send(peer, out, { relays })` sends one message to those relays whatever `only` says, and `up(url)` says whether a relay is on. `too(pub)` names relays that get a copy besides, for someone who may or may not read them: one taking it never makes a message `sent`. `aside(url)` keeps a relay for those `only` names it for: it brings in what it holds for you, and takes nothing you send anyone else. A message says which `relay` its first copy came from. One that waited, or is sent again, goes with `written` (ms), when it was first written: it keeps its date and its `id`, so whoever gets it twice can tell. What comes in carries that date twice: `written`, never later than now, to show, and `signed` as its writer signed it, for an app that acts on messages and should refuse old and future ones. `old` marks one a relay had kept for us from before it was connected. `ref(peer, out)` is that `id` before it's sent, or when it couldn't be, for carrying it another way under the same one.

- `GeoCarrier(seed, { nick, limit, each })`: `seed` is 32 secret bytes, kept by the app, that each cell's key comes from. `follow(cell)` and `unfollow(cell)`; `attach(url, socket)` and `detach(url)` as for Nostr. `nick` goes on each message as Bitchat's `n` tag. `limit` (300) is messages a minute per cell and `each` (10) per key; a replayed message (`old`) is held to `each` for the minute it says it was sent in. `announce()` sends presence, for the app to call every minute or so; `here(cell)` counts the others seen there in the last five minutes. `watch(cells)` keeps an eye on cells without following them: nothing is delivered and no presence goes out, but `activity(cell)` says how many are there (last five minutes), how many messages were sent in the last hour and when the last one was, for cells followed or watched. `closest(georelays(csv), cell)` from `anypath/geohash` gives the relays Bitchat uses for a cell; `encode(lat, lon, length)` gives the cell holding a position, and `neighbours(cell)` the eight around it, so an app can show what's busy nearby. `aside(urls)` names relays attached only for watching: they never learn the cells followed and get no messages or presence. Counts are what relays pass on: anyone can make keys, so they say how busy a cell looks, not who is really there. Watching still tells each relay which cells you asked about, so watch around a city-sized cell or larger, and only a handful.

- `BitchatCarrier(seed, { nick, state, limit, each })`: `seed` is 32 secret bytes, kept by the app, that both its Bitchat keys come from; anyone in range can read the name and the public keys, so give it one of its own. `start()` when the app begins looking for phones, `stop()` to say goodbye, a moment before closing the links. `add(link)` takes a connection either way round: `max`, the most bytes it takes at a time, `send(bytes)`, which may return a promise for when they've gone, and the events `data` and `close`. `SERVICE` and `CHARACTERISTIC` are what to look for and offer: one characteristic, written to by whoever connected and notified by the other; ask for an MTU of 512 or more. Call `tick()` every second while it's on. The chat everyone near is in is the channel `nearby` (`NEARBY`); a person is their key in hex, as in `Incoming.from`, `peers()` and `address`, ours. `file: { name, type, data }` in place of text sends a file, up to `caps.attached`; Bitchat shows JPEG photos and AAC recordings (`audio/mp4`), and its apps say only those arrived. To one person it goes only if their app has said it opens encrypted ones, else it fails with `NO_FILES`. `keep(addresses)` names people the app knows: they're asked to prove their signing key when near, and never forgotten. `share(address, secret)` tells someone your Nostr key, with proof, so you can go on writing over Nostr once apart, as making a favourite does in Bitchat; theirs comes as the event `route` (`{ from, nostr }`, `null` when taken back). `limit` (300) is lines a minute let in to the public chat by one link and `each` (30) from one person; someone in `keep` who has proven it's them isn't counted. Save `toJSON()` and hand it back as `state`, or a restart brings the last hours' messages in again.

- `NtfyCarrier({ open, publish }, { name, state, now })`: `follow(url)` and `unfollow(url)` a topic; `reconnect(server)` after a subscription drops, asking for what came since. `open(url)` returns a socket that emits `data` and `close`; `publish(url, text)` resolves to `{ status, id, time }`, the last two from the server's answer. `toJSON()` is what to save (how far each server was read, and the last message ids) and hand back as `state`, so what was sent while the app was closed comes in on the next start, with `at` saying when, as long as the server still keeps it (12 hours by default). A topic brings nothing from before the server first answered for it.

- `PrivateNtfyCarrier(secret, { open, publish }, post, { inbox, way, strangerLimit, state, now })`: `secret` is a 32-byte key (`keys()` in `anypath/keys` makes one), the next two as for `NtfyCarrier`, and `post(url, init)` a fetch for pushes. `inbox` is the topic we follow, if any. `way(key)` says how to reach someone, `{ topic }` or `{ push, vapid }` (a push subscription and the key pair it was made for), or `null` for a stranger; strangers get `strangerLimit` (10) messages a minute between them. `take(seal)` hands over a sealed message that came some other way, such as what a phone's push receiver was given while the app was closed; it comes in once, whichever ways it came. `fits(key, text, { choices, source })` says whether a text, with what goes beside it, fits in one message to them. `skew(server)` is how far the server's clock is ahead of ours, in ms, so an app can tell when ours is wrong. `reconnect(server)` and `toJSON()` as for `NtfyCarrier`. Messages carry `id` and `at`, when their writer signed them by the writer's own clock, even if that's later than now: an app that acts on them should refuse old ones, as a server can hold a message back or send it again, and future ones, whose age can't be told.

- `LogCarrier(store, secret, { name, state, max, maxEntries, maxBytes, timeout, answer, now })`: `store` is the app's Corestore (a namespace of its own is best) and `secret` 32 bytes that each conversation's log key comes from (`logKey(secret, id)`, fixed for good). `follow(id, { logs, devices, own })` starts a conversation the app calls `id`, or adds to it: your log in it is made, and each of the others' logs (`{ key, encryption }`, hex) followed from when you learn of it, up to `LOGS` (64) in all. `devices` are the keys the others' devices are known by, whose having a message counts as delivered; `own` are your other devices in it, which carry it but don't make it delivered; their logs are marked `own: true`, so their answers don't either. `mine(id)` resolves to your log's keys, to hand to the others. `add(conn, key, { link })` takes a connection from any carrier, to the device the app knows as `key` (the connection's own key unless the app proved another inside it): only the conversations that device is in replicate over it, so a stranger's link gets nothing. `link` is the app's name for that kind of connection (`bluetooth`, `internet`): `Incoming.link` is the one that brought a message, and `Sent.link` the one yours first went over from here, so an app needn't guess from who's connected. With two links to a device up, a message can go over both, and the other end's `Incoming.link` may be the other one; passed on by a device of your own, it's only the first step. Both are left out when it isn't known, such as a block that came last run and is read in this one. `unfollow(id, { purge })` ends a conversation, deleting its logs with `purge`; `prune(keep)` deletes every conversation you wrote to that isn't kept, such as a meeting cut short. `trim(id, before)` clears its entries from before a time (ms) from this device, theirs once read and yours once one of the others' devices has them; their copies stay theirs. Save `toJSON()` before it: a message read and not saved can't be read again. A device that never read what was cleared, and meets nobody who has it, reads on from the first entry still kept: one of several in a conversation, away for longer than you keep, misses those. The store gives the disk space back when it compacts. `toJSON()` is what to save (how far each log was read, how long yours is, what's still waiting to be delivered) and hand back as `state`: a store that comes back shorter than saved refuses to write (`STALE_LOG`) rather than fork your log. Each message has an `id`, the log and index, the same however often it's read. A log past `maxEntries` or `maxBytes` is read no further and emits `full`, and nothing past `maxEntries` is downloaded. A block that doesn't come within `timeout` is tried again after as long, or sooner when a peer joins or the log grows. `update` fires whenever what `toJSON()` returns changed, so the app can save it then. Answers wait `answer` ms so one covers everything read meanwhile, and ride on a message written meanwhile. `close()` before closing the store.

Both stream carriers take `timeout` (30 s) and `modes`, which is `['text', 'replicate']` by default; take one away to use a carrier for only messages or only replication.

### Writing a carrier

A carrier implements `Carrier` from `lib/types.ts`: `name`, `state`, `caps`, `live()`, `reaches(peer)`, `send(peer, out)`, `peers()`, and the `update` and `sent` events. It takes the smallest slice of a client it needs (see `Radio`, `Irc` and `Heard`) rather than the client itself, so it works with anything of that shape and tests against a fake. Each one gets a subpath export, a section here and its own test file.

## History from devices you trust

Most paths keep nothing: a line said on IRC while your phone sleeps is gone. anypath keeps history peer to peer instead. Every one of your devices appends what its own carriers see to its own core, and replicates the others' cores. A device that was away reads them from where it stopped, so whatever another device heard fills the gap.

```js
import { Recorder, RemoteCarrier } from 'anypath/history'

// On every device: its own carriers, and the other device's as a path too.
const remote = new RemoteCarrier('irc via pi', 'irc', piHistory, myOutbox, { self: 'phone', caps })
const paths = new AnyPath([new IrcCarrier(), remote])
const recorder = new Recorder(paths, myHistory) // what my carriers do, in my core
recorder.follow(piOutbox, 'pi') // send what the other device asks, with my carriers

paths.on('message', (msg) => {}) // heard here or in the other's core, once; msg.at says when
await remote.query('whois', 'ana') // asked of the pi's IRC: { ok: true, value } or { ok: false, reason }
```

The cores are Hypercores the app opens from its own Corestore and replicates over its own swarm. Each record read from another device is checked, and one that isn't right is passed over; `remote.close()` stops reading a device that's no longer yours. No device is special: one that stays on, a Raspberry Pi say, just has fewer gaps. An IRC nick allows one connection, so whichever device holds it records IRC, and the others send through it and ask it questions (`query`, IRC's `whois`). History from trusted contacts, for conversations you shared, comes next. [docs/history.md](docs/history.md) sets out whose history is accepted, what it proves and its limits.

## Where it's going

- **Nostr files**: NIP-17 file messages carrying the keys to a file kept on the sender's device and pulled over Hyperswarm or Bluetooth.
- **History from trusted contacts**, for the conversations you shared, as [docs/history.md](docs/history.md) sets out.
- **Bitchat** over Meshtastic, its frames on the radio's private port.
- **Proofs for strangers** (work, being nearby, an introduction) reported by each carrier, as above.
- **Real numbers** for Bluetooth and sound, measured between two phones.

anypath came out of [ekho](https://github.com/Casaide/ekho), a messenger for phones and desktops, which is the first app built on it.

## Tests

```
npm test            # brittle on Bare
npm run test:node   # brittle on Node 22.18+
npm run lint        # prettier --check . && lunte
npm run typecheck   # tsc --noEmit
```

Every carrier is tested through fakes of the outside world (a radio, an IRC client, a swarm, the air), the way an app would call it. Each module is TypeScript with erasable syntax only, imported as is: Bare strips the types, so there's no build step. Node strips them in this repo but not from `node_modules`, so as a dependency anypath is for Bare apps.

## Staying up

An app that must stay up should replace [safety-catch](https://github.com/mafintosh/safety-catch) for the libraries it uses, through `overrides` in its own `package.json`. Hypercore and others call it with errors they've caught, and it throws those that look like bugs again where nothing can catch them. anypath already drops the connection instead for what it reads itself, if it's handed the connection before anything else puts a Protomux on it.

## License

Apache-2.0
