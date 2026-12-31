# nudge

Tells your phone when a Claude chat is waiting for you: an Allow/Deny prompt, a question with choices, or in a project a decision card or a message that needs you. If it's still unanswered after a minute, a short message goes to [ekho](https://github.com/Casaide/ekho), sealed so that only your phone reads it, with a link to the chat.

It says which chat, by its title or by its folder and the start of what you last wrote, and what for: how Claude's message begins, its question with the choices, or the kind of action in Claude's own words, never the command. Once you've answered, it gets a ✅ in ekho. It approves nothing: you answer in the chat.

`address.json` holds this plugin's own key and your phone's address. Whoever has it can send you messages as this plugin, and read none. To stop it, uninstall it and remove its contact in ekho.
