# Claude plugin

Claude messages your phone when it needs you: to allow something, to answer a question, or in a project to look at a decision or a message. It comes to [ekho](https://github.com/Casaide/ekho) as a contact of its own, sealed so that only your phone reads it. Nothing is sent if you answer within a minute.

It says which chat and what for, with a link where there is one. Once you've answered, the message gets a ✅. You answer in Claude, not in ekho: the plugin can't approve anything, and what you write to it in ekho goes nowhere.

It works in Claude Code and in Claude's projects. Ordinary chats on claude.ai don't run it.

## Set it up

You need [Node](https://nodejs.org) 22.18 or newer, ekho on your phone, and a Nostr relay both can reach: your own or a public one, up to five.

1. Get it and build it:

   ```
   git clone https://github.com/Drache93/anypath
   cd anypath
   npm install
   cd claude
   npm install
   npm run build
   ```

2. Make its key and its link, with your relays:

   ```
   node tools/link.js start link.json Claude wss://relay.example.org
   ```

3. On your phone, scan the code or paste the link in ekho under **Settings** › **Machines**. Check that the key is the one your computer shows, then **Add**.
4. See which phones answered:

   ```
   node tools/link.js finish link.json
   ```

   Find the one that matches **Your key** in ekho, and finish with it as printed:

   ```
   node tools/link.js finish link.json <your phone's key> plugin/address.json
   ```

5. Install it where you use Claude:
   - **Claude Code on this computer:** `claude plugin marketplace add ./`, then `claude plugin install nudge@anypath`.
   - **Claude's projects:** make a zip with `(cd plugin && zip -r ../nudge.zip .)` and upload it at [claude.ai/customize/plugins](https://claude.ai/customize/plugins). The cloud environment has to allow your relays, and they go under `network` in `plugin/.claude-plugin/plugin.json` before you zip it.

Chats already open get it once they're restarted.

## What to know

- `link.json`, `plugin/address.json` and the zip hold the plugin's key. Whoever has it can message you as Claude, so keep them to yourself. Git leaves them out.
- A message has the chat's title, or its folder and the start of what you last wrote, and what Claude asks. For a command it's Claude's description of it, never the command.
- A relay sees your computer's internet address, and that it sent something to your phone's key, and when. It can't read it.
- To stop it, uninstall the plugin and remove the contact in ekho.

## Tests

```
npm run build
npm test
```
