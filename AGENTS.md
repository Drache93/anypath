# anypath: agent guide

Read this before changing anything. It holds the decisions behind the code, so a new session can continue without the original conversation.

## What anypath is

Every way a device can reach someone, behind one API. Each way is a carrier (LoRa through a Meshtastic radio, IRC, Hyperswarm, Bluetooth through ble-swarm, sound through wave-replicator). `AnyPath` holds them and answers: which carriers are up, what each can carry, who each reaches now, which to use for a message, and everyone seen across all of them, one entry per someone.

It's a library for Bare apps. Its tests also run on Node, but Node won't strip types from `node_modules`, so apps on Node can't use it without a build step. The library never touches hardware or sockets itself: the app connects the radio, the IRC client or the swarm and hands it to a carrier.

## Decisions already made

Don't relitigate these without the user.

1. **Never falls back by itself.** `send` uses one carrier and returns `next`, the other options; retrying elsewhere is the app's (and the user's) choice.
2. **Never sends two ways at once.** A bridge may already copy one path onto the other, so both would arrive twice.
3. **The app owns who's who.** A `Peer` is a carrier name to addresses map; a carrier reads only its own addresses. `identify` groups `peers()` into someones.
4. **Carriers take slices, not clients.** `Radio`, `Irc` and `Heard` in `lib/types.ts` are the few methods and events each carrier needs, so it works with any client of that shape and tests use fakes.
5. **Delivery states:** LoRa direct `sending -> delivered | failed`, LoRa channel `sending -> relayed | failed` (another radio repeated it), IRC `sent` (no receipts), stream carriers `delivered` once the peer answers, sound `sent` once played.
6. **Checked before read.** Anything longer than a carrier carries fails at once with `TOO_LONG` going out and is refused unread coming in.
7. **No build step.** Modules are TypeScript with erasable syntax only, imported as is; Bare strips the types.
8. **History is peer to peer: one core per device.** Each device's `Recorder` appends what its own carriers do to its own core; the others replicate it and read it from where they stopped (`RemoteCarrier`). No device has a special role, every carrier stays usable on every device, and `AnyPath` emits a message once even when it's both heard here and in another core. History is accepted only from a core whose key your state already knows, as `docs/history.md` sets out. No bouncer or server history, and no replaying a client's events.
9. **Carriers report what proved a sender, never who it is.** `Incoming.proof` is the key that signed the message or that only its sender writes with (`key`), or the account an IRC server names (`server`); absent when the name is only a claim (IRC nicks, radio names, bridges, Bitchat places, ntfy). Deciding a key belongs to a person is the app's, from keys it got in person.
10. **Data for the app rides the carriers that prove a sender.** `Outgoing.data` (`caps.data`: Nostr as sealed kind 30078, the log carrier as trailing entry fields older readers skip) carries what an app says to itself on another device, with the same `proof` as a message; acting on it is the app's, only when that proof is a key it already trusts. `AnyPath.send` routes data only to carriers with `caps.data`. The body carries its own order (relays replay), and delivered means replicated, not understood.
11. **A room's secret is enough to share in it, and the author's signature says who wrote it.** `Rooms` (`lib/rooms.ts`) isn't a carrier: it keeps small sealed records, newest per slot, for everyone holding the secret. Each record is signed by its author inside an event signed by the room's key, both with the same date and the inner one naming the room and slot, so a member can't replay, move or fake another's. Records are passed on exactly as signed, over relays (`RoomRelays`) and direct links (`RoomLinks`) alike, so neither is needed and everyone settles by the relays' own rule. The keys derived from the secret are pinned by a test vector. A link sends nothing before the other side proves it holds the secret for its own end of that link. How many records a room keeps is the app's (`most`, `each`), and relays that answer with only their newest are asked for the older ones, so a room of thousands comes back whole.

12. **A machine is just an end with a key.** Nothing in the library or on the wire says "bot": the command in `cli/` and an app on a phone are the same to each other. It goes over an ntfy server or Nostr relays, whichever its owner types when setting it up (none suggested), and never both: one machine, one way, so nothing falls back or arrives twice. The relays are the machine's own choice and go in its invite; the phone uses those for it, whatever it uses for everyone else.
13. **What the command may do is bounded.** It listens only to keys someone at its terminal said yes to. `listen` runs a fixed argument list by exact word: no shell, nothing from the message in it, nothing over five minutes old or dated in the future, and a message is saved as read before it runs, so never twice. `ask` takes only an answer that names its question, or names none and is signed after it went out: one left from an earlier question never answers the next. `read` only prints, from a place of its own, moved once printed: a message may come twice, never not at all. What might answer an open question is held back, not dropped.

14. **What a message answers goes beside its text, never instead.** LoRa has replies of its own; Nostr and the log name the message (`answering`), and the text quotes it too, so older readers, other clients and IRC still say what's answered. The library writes and reads both forms; matching one to a message and drawing it is the app's.
15. **A mention is only text, written as the network it goes over writes one.** `@!node`, `@[name]` or `@nick`: no field beside it, so stock apps, bridges and anyone who writes the same are read alike. Who is meant, picking them and drawing it is the app's.
16. **A question's answers go beside its text too, never instead** (`lib/choices.ts`). Nostr and private ntfy carry them (`choices`, a tag of ours that chat clients pass over) and the text lists them for everyone else. All or none: up to 8 short ones a button can show whole, as what's on a button is exactly what's sent back. Whoever answers names the question (`answering`), so a button tapped late can't answer a newer one. Drawing them, and when to take them away, is the app's.
17. **What a message is from goes beside its text too, never instead** (`lib/source.ts`): `source`, a few words such as a program's name, for an end that sends for several things. It's still one end with one key: a source is only its sender's word, never someone of its own to trust, reach or answer apart.
18. **On Bitchat's mesh we are a Bitchat app like any other** (`lib/bitchat.ts`): its packets, its Noise suite (SHA-256, not Holepunch's), its keys, nothing of ours on the wire. The published examples (`test/bitchat/`) are copied whole from its repo and never edited; when Bitchat changes them, copy them again. The key derivation from the seed can't change. Kept so nobody undoes it:
    - An announcement is signed by the signing key it names, which proves nothing about the encryption key beside it: anyone can announce someone else's. So a public message has a `proof` only once that signing key came inside an encrypted session (`Mesh.prove`), and a proven key is never replaced by an announcement.
    - A packet is marked as seen only once its signature holds, so a false copy can't keep the real one out; which link is whose (`_bind`) is only a hint for where files go, since an announcement can be played back.
    - What's passed on is sent exactly as it came, compressed or not: the signature covers those bytes. Ours go uncompressed.
    - An address of eight `ff` means everyone too, and is signed (Android writes it, iPhones leave it out): `Packet.all` keeps which.
    - Limits on strangers go by link, not only by who they say they are: names are free. Nothing unsigned (a handshake begun, something that won't open) ends a session that works. Everyone on a shared link shares its limits, as nobody can say who wrote.
    - Files go only to an app that said, inside this session, that it opens encrypted ones: the older way is readable by everyone who passes it on.
    - Read marks are never sent, and one received counts as delivered.
    - Once apart, it goes on over Nostr (`lib/bitchat/letters.ts`), only with people the app says read with Bitchat, and in its older sealing: every version reads that, and a plain NIP-17 message makes theirs stop saying what arrived. The sender's address in it is made up. Only known people are told theirs arrived.
    - Not spoken: live voice, groups, notices, couriers, and Bitchat's own tunnel over LoRa. Signed ones are passed on.

## Layout

| Path                  | What it is                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`            | `AnyPath`: carriers, options, route, send, peers                                                                                                 |
| `lib/types.ts`        | `Carrier`, `Caps`, `Peer`, `Sent`, `Seen`, and the `Radio`, `Irc`, `Heard` slices                                                                |
| `lib/lora.ts`         | Meshtastic, through a bare-meshtastic `Client`                                                                                                   |
| `lib/irc.ts`          | IRC, through any client with the `Irc` shape                                                                                                     |
| `lib/stream.ts`       | `StreamCarrier`: messages on a protomux channel, connections for replication                                                                     |
| `lib/mux.ts`          | A connection's Protomux: a fault reading what a peer sent costs its connection                                                                   |
| `lib/hyperswarm.ts`   | `StreamCarrier` with Hyperswarm's caps                                                                                                           |
| `lib/ble.ts`          | `StreamCarrier` with ble-swarm's caps                                                                                                            |
| `lib/nostr.ts`        | Nostr direct messages (NIP-17) over relays, through a socket slice                                                                               |
| `lib/nostr/`          | The web globals nostr-tools needs, loaded on Bare only (`#nostr-globals`)                                                                        |
| `lib/geo.ts`          | Bitchat's location channels: public chat in a geohash cell over Nostr, a key per cell                                                            |
| `lib/rooms.ts`        | Small sealed records shared by everyone who holds a room's secret                                                                                |
| `lib/rooms-nostr.ts`  | Those records kept on Nostr relays, through the app's sockets                                                                                    |
| `lib/rooms-link.ts`   | Those records over direct links, with no relay                                                                                                   |
| `lib/geohash.ts`      | Geohash cells: valid, centre, level, and the relays Bitchat uses for a cell                                                                      |
| `lib/bitchat.ts`      | Bitchat's Bluetooth mesh: the chat near you, private messages, files, over links the app hands it                                                |
| `lib/bitchat/`        | What that's made of: packets, what's in them, pieces, Noise and its sessions, the mesh, catching up, swapping Nostr keys, its letters over Nostr |
| `lib/ntfy.ts`         | ntfy topics as channels: one WebSocket per server, publishing over HTTPS, through the app's opener and publisher                                 |
| `lib/ntfy-private.ts` | Private messages over ntfy between ends that hold each other's keys: to a topic, or a phone's push app                                           |
| `lib/seal.ts`         | Sealing and opening those messages (NIP-59), and the wrap that names neither end                                                                 |
| `lib/ways.ts`         | How an end is reached; the invite and the hello two ends begin with                                                                              |
| `lib/push.ts`         | Web Push: encrypting to a device (RFC 8291), VAPID, sending                                                                                      |
| `lib/replies.ts`      | Replies and reactions as text: written, and read back                                                                                            |
| `lib/choices.ts`      | A question's answers: which can be buttons, and the line that says them in the text                                                              |
| `lib/source.ts`       | What on its sender's end a message is from, and that said in the text                                                                            |
| `lib/label.ts`        | Whether a few words can be shown whole: a choice, a source                                                                                       |
| `lib/mentions.ts`     | Mentions in the text, written as each path has them, and read back                                                                               |
| `lib/keys.ts`         | A key pair, and a key short enough to compare                                                                                                    |
| `cli/`                | The `anypath` command for machines with no screen, its own package; it and `claude/` alone open sockets                                          |
| `scripts/pack-cli.sh` | The command as one file npm installs from GitHub; a new version in `cli/package.json` releases it                                                |
| `claude/`             | A Claude plugin that messages a phone when a chat waits, its own package, on Node; never commit its key (`link.json`, `address.json`)            |
| `lib/log.ts`          | `LogCarrier`: a conversation as a set of replicated Hypercores, one per device in it                                                             |
| `lib/wave.ts`         | Sound: broadcast, Morse and a small-core replicator                                                                                              |
| `lib/history.ts`      | `Recorder` (a device's carriers into its own core) and `RemoteCarrier` (another device's carrier, read from its core)                            |
| `docs/api.md`         | `AnyPath`, events, delivery states, writing a carrier                                                                                            |
| `docs/carriers.md`    | Each carrier: how it works, its options and limits                                                                                               |
| `docs/messages.md`    | What a message carries besides its text                                                                                                          |
| `docs/trust.md`       | Who can read a message, and what proves who sent it                                                                                              |
| `docs/rooms.md`       | Rooms: what a group shares, and how                                                                                                              |
| `docs/history.md`     | History from trusted devices, then trusted contacts: design and trust rules                                                                      |
| `test/`               | brittle tests, one file per module; `test/fake.ts` holds the fakes, `test/bitchat/` Bitchat's own examples and the air between phones            |
| `modules.d.ts`        | Types for dependencies that have none                                                                                                            |
| `assets/logo.svg`     | The logo, used by the README                                                                                                                     |

## Conventions

- **Test first, with brittle.** Every change ships with tests; a bug fix lands with the test that failed before it. Test the public API the way an app calls it, through fakes for the outside world; never pin misuse.
- **Holepunch JS house style** (`.claude/skills/js-house-style`, apply its review checklist): small single-purpose modules, `(required, opts = {})` constructors, all fields declared in the constructor, no async in constructors, no defensive guards, `b4a` not `Buffer`, `bare-events` for emitters.
- **TypeScript, erasable syntax only:** no enums, namespaces, parameter properties or `private`; use `_name`. ESM with explicit `.ts` imports and `import type`. CommonJS dependencies: default import, then destructure.
- **Formatting:** `prettier-config-holepunch` and `lunte`.
- **Dependencies match npm:** versions from `npm view <name> version`, never from memory.
- **Conventional Commits** for messages and branch names (`feat(lora): ...`, `fix/irc-rename`).
- **A new carrier** implements `Carrier`, gets a subpath export in `package.json`, a row in the README's table, a section in `docs/carriers.md` and its own test file.
- **The README is for someone new:** short, in plain words, every claim true of the code. How things work and every option go in `docs/`.

## Running

```
npm install
npm test            # brittle on Bare
npm run test:node   # brittle on Node 22.18+
npm run lint        # prettier --check . && lunte
npm run typecheck   # tsc --noEmit, cli included
npm install --prefix cli && npm test --prefix cli
npm install --prefix claude && npm run build --prefix claude && npm test --prefix claude
```

## Next steps

- **Nostr carrier: done** (`lib/nostr.ts`). What it rests on, kept so nobody undoes it:
  - `nostr-tools` runs on Bare once `bare-encoding/global` and `bare-crypto/global` are loaded (`TextEncoder`, `TextDecoder`, `crypto.getRandomValues`). `#nostr-globals` loads them on Bare only, and must be imported before `nostr-tools` anywhere, tests included.
  - `nip17.unwrapEvent` refuses a bad seal signature and a rumor whose `pubkey` isn't the seal's, but not a bad wrap signature: the carrier calls `verifyEvent` on every wrap first.
  - It takes a socket slice, not `nostr-tools`' relay classes, which expect the browser `WebSocket`. Tests drive it against the in-memory relay in `test/nostr/fake-relay.ts`.
  - Relays replay up to two days of wraps on every subscribe, so the app saves `toJSON()` (where to ask from, and the wraps taken since then, by date) and hands it back as `state`; otherwise each restart brings old messages in again. A wrap's date is its sender's to pick: it's clamped to now before it moves `since`, only a message that's let in moves it, and a saved `since` is never later than now less two days. A stranger's wrap dropped by the limit isn't saved, so it comes in once they're known: with `again`, or next run.
  - `again(keys)` can't ask for one sender's wraps, as each is signed by a one-time key: it asks for all a relay has from the last month and takes only theirs. So wraps taken are kept for that month, however late relays are asked from, or they'd come in twice. Someone else's wrap seen there isn't marked as dropped, or it would never come from the relay that has it for the first time.
  - Next for it: NIP-17 file messages (kind 15) for files over P2P, reconnecting relays (the app's job today), and the stranger proofs (NIP-13 work).
- **History from trusted contacts** (`docs/history.md`, step 2): one encrypted log per shared conversation, followed only if its key is already known, capped, shown as recorded by that contact.
- **Bitchat location channels: done** (`lib/geo.ts`). Kinds 20000 (message) and 20001 (presence) with the cell in a `g` tag and the nickname in `n`; a key per cell, HMAC-SHA256 of the cell under the seed, as Bitchat does; relays nearest the cell from Bitchat's `relays/online_relays_gps.csv`, ties by URL so everyone picks the same.
- **Log carrier** (`lib/log.ts`): messages by replication rather than packets. A conversation (two people, someone's devices, a room) is one log per device, and every device in it follows all of them, so any two that meet bring each other up to date: messages spread through the group for free, with nobody outside needed (that's not a hop mode, just replication). Delivered comes from an `upload` to one of the others' devices, or from an answer entry (`seen`, per log) that came back by any route. What it rests on, kept so nobody undoes it:
  - A connection replicates only the conversations whose `devices` or `own` include the key it's added under (`add(conn, key)`), never the whole store: a stranger's link gets nothing, even one that knows a log's keys.
  - A read moves on only once its block arrived; a block that won't come stops reading until the next append. Only a block that doesn't decode is passed over. One reader per log.
  - Which kind of link carried a message comes from the peer its block came from (`Incoming.link`) or first went to (`Sent.link`), never from who's connected: two links to one device can be up at once, and Hypercore often sends a block over both, so the two ends may differ. Hypercore stores a block before it says `download`, so a read waits for that a moment, and an `upload` can come before `append` resolves, so it's kept until then. A block that came last run has none.
  - Appends go one after another, and a sent message is keyed by the index its append returned. Pending sends are in `toJSON().sent`, so they reach `delivered` after a restart under the same id.
  - `trim(id, before)` clears older entries on this device alone: theirs once read, yours once one of the others' devices has them and nothing in them still waits. Every entry of yours then says the first one you keep (`from`, trailing), written before anything is cleared. Whoever finds a block won't come, that it's before `from`, and that nobody connected has it, reads on from the next one that's there. A reader from before `from` waits for good if it needs a cleared block. One device having yours is enough to clear them, right for two people with a device each: a room, or someone's second device, away longer than what's kept loses the rest, so settle that before trimming either. The log itself holds `from`, never the state. Save the state before a trim.
  - What's asked for ahead ends where the log does (`_download`, again on each append): Hypercore picks parts of a range at random, so one past the end mostly asks for nothing.
  - `written` guards against a rolled-back store (a restored backup): writing to it would fork your log, so it fails with `STALE_LOG`.
  - The log key derivation (`logKey`) is pinned by a test vector: keys are handed over in person, so it can't change.
    Next: "delivered to k of N" in rooms, removing someone from a room (new logs under a new key for those left), and handing log keys to a conversation's new devices.
- Measure BLE and sound throughput between two real phones; the caps are guesses until then.
- Open question: allow sealed direct messages over sound?
