# anypath: agent guide

Read this before changing anything. It holds the decisions behind the code, so a new session can continue without the original conversation.

## What anypath is

Every way a device can reach someone, behind one API. Each way is a carrier (LoRa through a Meshtastic radio, IRC, Hyperswarm, Bluetooth through ble-swarm, sound through wave-replicator). `AnyPath` holds them and answers: which carriers are up, what each can carry, who each reaches now, which to use for a message, and everyone seen across all of them, one entry per someone.

It's a library for Bare apps. Its tests also run on Node, but Node won't strip types from `node_modules`, so apps on Node can't use it without a build step. It never touches hardware or sockets itself: the app connects the radio, the IRC client or the swarm and hands it to a carrier.

## Decisions already made

Don't relitigate these without the user.

1. **Never falls back by itself.** `send` uses one carrier and returns `next`, the other options; retrying elsewhere is the app's (and the user's) choice.
2. **Never sends two ways at once.** A bridge may already copy one path onto the other, so both would arrive twice.
3. **The app owns who's who.** A `Peer` is a carrier name to addresses map; a carrier reads only its own addresses. `identify` groups `peers()` into someones.
4. **Carriers take slices, not clients.** `Radio`, `Irc` and `Heard` in `lib/types.ts` are the few methods and events each carrier needs, so it works with any client of that shape and tests use fakes.
5. **Delivery states:** LoRa direct `sending -> delivered | failed`, LoRa channel `sending -> relayed | failed` (another radio repeated it), IRC `sent` (no receipts), stream carriers `delivered` once the peer answers, sound `sent` once played.
6. **Checked before read.** Anything longer than a carrier carries fails at once with `TOO_LONG` going out and is refused unread coming in.
7. **No build step.** Modules are TypeScript with erasable syntax only, imported as is; Bare strips the types.
8. **History is peer to peer.** A client is kept on an always-on device you trust (`Keeper`) and every other device replays its log (`Kept`); history is accepted only from a log whose key your state already knows, as `docs/history.md` sets out. No bouncer or server history in anypath.

## Layout

| Path                | What it is                                                                        |
| ------------------- | --------------------------------------------------------------------------------- |
| `index.ts`          | `AnyPath`: carriers, options, route, send, peers                                  |
| `lib/types.ts`      | `Carrier`, `Caps`, `Peer`, `Sent`, `Seen`, and the `Radio`, `Irc`, `Heard` slices |
| `lib/lora.ts`       | Meshtastic, through a bare-meshtastic `Client`                                    |
| `lib/irc.ts`        | IRC, through any client with the `Irc` shape                                      |
| `lib/stream.ts`     | `StreamCarrier`: messages on a protomux channel, connections for replication      |
| `lib/hyperswarm.ts` | `StreamCarrier` with Hyperswarm's caps                                            |
| `lib/ble.ts`        | `StreamCarrier` with ble-swarm's caps                                             |
| `lib/wave.ts`       | Sound: broadcast, Morse and a small-core replicator                               |
| `lib/keep.ts`       | `Keeper` and `Kept`: a client kept on an always-on device, its log the history    |
| `docs/history.md`   | History from trusted devices, then trusted contacts: design and trust rules       |
| `test/`             | brittle tests, one file per module; `test/fake.ts` holds the fakes                |
| `modules.d.ts`      | Types for dependencies that have none                                             |
| `assets/logo.svg`   | The logo, used by the README                                                      |

## Conventions

- **Test first, with brittle.** Every change ships with tests; a bug fix lands with the test that failed before it. Test the public API the way an app calls it, through fakes for the outside world; never pin misuse.
- **Holepunch JS house style** (`.claude/skills/js-house-style`, apply its review checklist): small single-purpose modules, `(required, opts = {})` constructors, all fields declared in the constructor, no async in constructors, no defensive guards, `b4a` not `Buffer`, `bare-events` for emitters.
- **TypeScript, erasable syntax only:** no enums, namespaces, parameter properties or `private`; use `_name`. ESM with explicit `.ts` imports and `import type`. CommonJS dependencies: default import, then destructure.
- **Formatting:** `prettier-config-holepunch` and `lunte`.
- **Dependencies match npm:** versions from `npm view <name> version`, never from memory.
- **Conventional Commits** for messages and branch names (`feat(lora): ...`, `fix/irc-rename`).
- **A new carrier** implements `Carrier`, gets a subpath export in `package.json`, a section in the README and its own test file.

## Running

```
npm install
npm test            # brittle on Bare
npm run test:node   # brittle on Node 22.18+
npm run lint        # prettier --check . && lunte
npm run typecheck   # tsc --noEmit
```

## Next steps

- **Nostr carrier** (NIP-17 direct messages over relays), next. The spike in `test/nostr.ts` settled what it rests on:
  - `nostr-tools` runs on Bare once `bare-encoding/global` and `bare-crypto/global` are loaded (it needs `TextEncoder`, `TextDecoder` and `crypto.getRandomValues`). `#nostr-globals` in `package.json` loads them on Bare only.
  - `nip17.unwrapEvent` already refuses a seal with a bad signature or a rumor whose `pubkey` isn't the seal's. It does not check the outer wrap's signature: the carrier must call `verifyEvent` on every wrap first.
  - The relay conversation (NIP-01 with NIP-42 auth) is a few JSON frames over `bare-ws`, so the carrier takes a socket slice like `Irc`, not `nostr-tools`' own relay classes, which expect the browser `WebSocket`.
- **History from trusted contacts** (`docs/history.md`, step 2): one encrypted log per shared conversation, followed only if its key is already known, capped, shown as recorded by that contact.
- Bitchat location channels over Nostr, after the Nostr carrier.
- Measure BLE and sound throughput between two real phones; the caps are guesses until then.
- Open question: allow sealed direct messages over sound?
