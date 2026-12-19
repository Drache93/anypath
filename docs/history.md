# History: what you missed, from devices you trust

Most paths keep nothing for you. An IRC server without `chathistory` forgets a line once it has passed, a Meshtastic radio holds only a few packets, and a phone asleep in a pocket misses whatever was said meanwhile. The fix here is peer to peer: a device you trust that stayed on records what it saw, and your other devices read that record when they come back. First your own devices, then trusted contacts, for conversations you shared with them.

## Step 1: your own always-on device

`lib/keep.ts` keeps a client on an always-on device, a Raspberry Pi, an old phone or a desktop, and hands everything it does to your other devices.

- **`Keeper`**, on the always-on device, holds the client (an IRC connection, say) and turns each of its events into an entry: when it happened, what it was, and the client's properties just after. The app appends the entries to a log that its other devices replicate, a Hypercore with its own block encryption.
- **`Kept`**, on each other device, stands in for the client. The app applies the log's entries to it in order, from where it stopped, and it emits the same events, with `kept.at` saying when each happened. Its methods (`privmsg`, say) turn into calls the app passes back to the keeper, which runs only the methods its spec names.

The log is the history. A phone that slept for an hour reads an hour of entries and has every line, dated as it was said. Nothing is fetched from the network, and nothing is lost as long as the keeper stayed up.

The keeper owns the client, so it also owns the login. A network with one session per nick, like most IRC servers, then has one session, on the always-on device, and every other device goes through it. A device on the radio keeps the radio: a radio pairs with one device at a time, and LoRa has to work with no internet. So paths can be kept on different devices, each by whichever is best placed to hold it.

What a keeper is trusted with: everything its client sees, and the login. It's your own device, linked the way your other devices are, so it's trusted as they are. The entries are encrypted at rest and on the wire, as every core is.

Specs: `IRC` is the `Irc` slice that anypath's IRC carrier uses, so `new IrcCarrier().attach(kept)` works over a kept client. An app with more of IRC (channel lists, `WHOIS`) passes its own spec. Arguments must survive JSON, since entries go through a log.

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

Nostr relays store direct messages (NIP-17 gift wraps) for the people they're addressed to, so a device that was away asks its inbox relays for what came in since it was last online. The query starts 2 days before that, because NIP-17 sets a random timestamp up to 2 days in the past on purpose, and drops repeats by event id. No always-on device is needed for those. Bitchat's location channels are ephemeral and aren't stored, so a keeper is still the only way to catch up on them.
