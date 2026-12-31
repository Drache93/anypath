# History: what you missed, from devices you trust

Most paths keep nothing for you. An IRC server without `chathistory` forgets a line once it has passed, a Meshtastic radio holds only a few packets, and a phone asleep in a pocket misses whatever was said meanwhile. The fix here is peer to peer: a device you trust that stayed on records what it saw, and your other devices read that record when they come back. First your own devices, then trusted contacts, for conversations you shared with them.

## Using it

Each device writes what it hears to a list of its own, a Hypercore, and copies the others'. The app opens these from its own Corestore, with JSON values, and replicates them between its devices.

```js
import { Recorder, RemoteCarrier } from 'anypath/history'

// On the phone. piHistory: what the Pi heard. myOutbox: what this phone asks the Pi to do.
const remote = new RemoteCarrier('irc via pi', 'irc', piHistory, myOutbox, {
  self: 'phone',
  caps: new IrcCarrier().caps // until the Pi says its own
})
const paths = new AnyPath([new IrcCarrier(), remote])
const recorder = new Recorder(paths, myHistory) // what this phone hears
recorder.follow(piOutbox, 'pi', done) // do what the Pi asks, with this phone's carriers

paths.on('message', (msg) => {}) // heard here or by the Pi, once; msg.at says when, if the Pi did
await remote.query('whois', 'ana') // asked by the Pi: { ok: true, value } or { ok: false, reason }
```

The Pi does the same the other way round: a `Recorder` of its own that follows the phone's outbox. Without it nothing asked of the Pi gets done.

The recorder's `done (device, index)` event says how far an outbox was read. Save the number and pass it as `done` next run (0 the first time), or everything asked before is sent again.

`remote` is one more way to send, by way of the Pi. Save its `read` event's number and pass it as `start` next run. `remote.close()` stops reading a device that's no longer yours.

Not recorded: what you send yourself over IRC or that fails at once, incoming LoRa messages, which don't come through `AnyPath` yet (see [api.md](api.md#events)), and messages that carry an `at` date, such as private ntfy's and a shared log's.

## Step 1: your own devices

"I have data on a key; peers may have more." Every device keeps its own history core and replicates the others'. History is all of them together.

- **`Recorder`** (`lib/history.ts`), on every device, appends to that device's own core what its own carriers do: each message that comes in, dated; each send that changes later or that another device asked for, and how it went; and each change in a carrier's state, caps and peers (at most once per `every`). What came from another device isn't recorded again, since it's in that device's core already.
- **Replication fills the gaps.** A device that was away reads each other device's core from where it stopped, as replication brings it. Nothing is replayed or fetched from the network, and no device is special: one that stays on, a Raspberry Pi say, just has fewer gaps. It can also hold every core for the others the way a blind peer does.
- **`RemoteCarrier`**: another device's carrier, as a path of this one's (`irc via pi`). It reads that device's core and emits its messages with `at` set to when they were said. Its state, caps and peers are that carrier's. What it sends goes into this device's outbox, the other device's `Recorder` sends it with the carrier it holds, and the result comes back in its core. Its `network` (`irc`) is the carrier it stands for: it reads those addresses, and its messages carry that `via`. Started again from where it stopped, it takes its state from the last record of that carrier before there, so a restart doesn't forget the carrier is on. `query` asks a question of that carrier (IRC's `whois` or `list`) the same way: a `Query` in the outbox, shaped so an older device skips it, and an `answer` record back, matched by id; only while the other device can be reached, and it gives up after `timeout`.
- **Every path stays usable everywhere.** A device keeps its own carriers next to the remote ones, and `AnyPath` routes over whichever is up. An IRC nick allows one connection, so whichever device holds it hears IRC and records it, and the others send through it while they can't connect themselves.
- **Once per message.** The same message on the same network, from the same sender to the same place, within 2 minutes, is emitted once by `AnyPath`, whether it was heard here or found in another device's core. Only exact copies are dropped: nothing is guessed.
- **Checked.** An ask from another device's outbox is checked and capped before it's sent, and it's taken as being from the device whose outbox it's in, so no device can answer for another.

What a device is trusted with: everything its carriers see, and the logins they use. These are your own linked devices, and every core is encrypted at rest and on the wire.

## Step 2: trusted contacts (designed, not built)

A trusted contact who was in the same conversation can fill your gaps: they saw the same channel lines, and they have your direct messages with them. The rules below decide whose record is accepted, what it can say, and what it proves.

### Whose history is accepted

The same check Autobase makes before it fast-forwards. Autobase jumps ahead to a view only if that view is signed by indexers its own current view already lists, and only if it includes this device's own writer. Here:

1. **Only keys your view already knows.** A history log is followed only if its key is already in your state: one of your linked devices, or a key a contact gave you through a private path (your devices' link, a QR code in person, an encrypted direct message). A log offered by anyone else is never opened, however it arrives.
2. **Signed by its writer.** A Hypercore checks every block against its key, so a log can't be altered by whoever relays it. A blind peer or mirror can hold it for when the contact is offline, and sees only ciphertext.
3. **Only conversations you were in.** A contact's log is one log per conversation they share with you: one for a channel you're both in, one for your direct messages together. Each is encrypted with its own key, handed only to the people it's for. They never hand out a log of conversations you weren't part of, so following one shows nothing new about anyone else.
4. **Only the time you were both there.** Entries from before you joined or after you left are ignored, as you'd have had no way to see them yourself.

### What it proves

- **Your own devices** are trusted as you are: what they recorded is what you'd have seen.
- **A contact's record of a signed path** (Nostr, where each message carries its author's signature) proves itself: the original signed event travels in the entry and is checked as if it had arrived live.
- **A contact's record of an unsigned path** (IRC, LoRa channel text) proves only that the contact saw it. Those lines are shown as recorded by that contact. They fill gaps but never replace what you saw yourself. If your contact's record and yours disagree about the same line, yours wins.

### Limits

- **Capped.** At most so many entries per contact per day are read. A contact's log can't flood your device, and a compromised contact can do no more than fill one conversation.
- **Deduplicated.** The same line on the same path, from the same sender, within 2 minutes, is one message, whoever recorded it. Each copy adds its recorder to the list.
- **Revocable.** Removing a contact, or taking back their trust, stops following their logs at once. They rotate a conversation's key when someone leaves it, so whoever left reads nothing after that.
- **Opt-in on both sides.** Serving history tells your contacts when you were online and what you saw. Nobody serves by default: a contact chooses to serve a conversation, and you choose to accept theirs.

## Step 3: paths that keep history themselves

Nostr relays store direct messages (NIP-17 gift wraps) for the people they're addressed to, so a device that was away asks its inbox relays for what came in since it was last online. The query starts 2 days before that, because NIP-17 sets a random timestamp up to 2 days in the past on purpose, and drops repeats by event id. No always-on device is needed for those. Bitchat's location channels are ephemeral and aren't stored, so one of your own devices having heard them is still the only way to catch up on them.
