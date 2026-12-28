# Computer use for Claude threads

Lets Claude see and use native Mac apps from a Relay or T3 Code thread. Claude's built-in computer use needs an interactive terminal session, so threads can't use it.

[Peekaboo](https://github.com/openclaw/Peekaboo) (MIT) does the seeing and clicking. `server.mjs` is an MCP server in front of it that decides what is allowed.

## Rules

- **You approve each app, once per session.** The card appears in every permission mode, including Full access.
- **Claude threads only.** T3 Code accepts these cards by itself for Codex in Full access, so other agents are refused.
- **Some apps are always off limits:** Relay and T3 Code, Peekaboo, other agents' apps, terminals and code editors, password managers, Finder, System Settings and web browsers. The list matches known identifiers; browsers are also recognised by the links they open.
- **One thread at a time.** Another thread can take over after two idle minutes, or when the first one's session ends.
- **Stop** in the thread ends the current run of actions. An action already sent to the app is not undone.
- Apps are used in the background. The server never brings a window to the front.

These rules cover this server only. An agent with shell access can run the `peekaboo` command directly while Peekaboo is open, so quit Peekaboo when you don't need it.

## Set up

Needs macOS 15 or later and Node 22 or later.

1. Install the Peekaboo app and its command-line tool, 4.11.1 or later.
2. Open Peekaboo and grant Screen Recording, Accessibility and Event Synthesizing in its **Permissions…** window.
3. In **Settings → Tools**, add an MCP server:
   - Command: the full path to `node`
   - Argument: the full path to `server.mjs`
   - `RELAY_PEEKABOO`: the full path to the `peekaboo` command, unless it is on the `PATH`
4. Start a new Claude thread.

## Limits

- `press` works only if the app already holds keyboard focus. `set_text` fills a field without it.
- An app must show a window. One that is minimized, on another desktop or waiting on a macOS prompt can't be used until you bring it back.
- Peekaboo can't confirm most clicks, so every action is followed by a new look at the window.

## Test

```sh
node --test computer-use/server.test.mjs
```
