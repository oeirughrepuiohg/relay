# Computer use for Claude threads

Lets Claude see and use native Mac apps from a Relay or T3 Code thread. Claude's built-in computer use needs an interactive terminal session, so threads can't use it.

[Peekaboo](https://github.com/openclaw/Peekaboo) (MIT) does the seeing and clicking. `server.mjs` is an MCP server in front of it that decides what is allowed.

## Rules

- **You approve each app, once per session.** The card appears in every permission mode, including Full access.
- **Claude threads only.** T3 Code accepts these cards by itself for Codex in Full access, so other agents are refused.
- **Some apps are always off limits:** Relay and T3 Code, Peekaboo, other agents' apps, terminals and code editors, password managers, Finder, System Settings and web browsers. The list matches known identifiers; browsers are also recognised by the links they open.
- **One thread at a time.** Another thread can take over after two idle minutes, or when the first one's session ends.
- **Stop** in the thread ends the current run of actions. An action already sent to the app is not undone.
- **Taking over the screen needs a second approval.** Claude works in the background unless an app draws its own controls, as Blender does. Those need the window in front, your pointer and your keyboard. Your app comes back to the front afterwards.

These rules cover this server only. An agent with shell access can run the `peekaboo` command directly while Peekaboo is open, so quit Peekaboo when you don't need it.

## Full access

Choose **Full access** in **Settings → Tools → Computer use** to stop the cards. Agents can then use every app that isn't off limits, and take over the screen, without asking. This also allows other agents, such as Codex. One thread at a time and Stop still apply. Changes reach new threads only.

## Set up

In Relay, follow [Computer use](../README.md#computer-use). The switch manages an MCP server named `relay-computer` for all projects. A project with its own server of that name keeps using its own, whatever the switch says.

In T3 Code, or to run it from this folder, install the app from [Peekaboo's releases](https://github.com/openclaw/Peekaboo/releases/latest) and put the `peekaboo` command in `/usr/local/bin`, `/opt/homebrew/bin` or `~/.local/bin`. Both must be 4.11.1 or later. Then add an MCP server in **Settings → Tools**, which needs Node 22 or later:

- Command: the full path to `node`
- Argument: the full path to `server.mjs`
- `RELAY_COMPUTER_ACCESS`: `full` for full access; leave it out to be asked
- `RELAY_PEEKABOO`: the full path to the `peekaboo` command, if it isn't in one of the usual folders

## In the app

- `computerUse.ts` runs in the desktop app. It writes the script the MCP server entry starts, reports Peekaboo's state, and installs it. It accepts one pinned release, checked by SHA-256. The app goes in `/Applications`, or `~/Applications` without admin rights. The command goes in `~/Library/Application Support/Relay/peekaboo`.
- `ComputerUseSection.tsx` is the Settings section.
- `../computer-use.patch` connects both to T3 Code.

## Limits

- In the background, `press` works only if the app already holds keyboard focus. `set_text` fills a field without it.
- An app must show a window. One that is minimized, on another desktop or waiting on a macOS prompt can't be used until you bring it back.
- Peekaboo can't confirm most clicks, so every action is followed by a new look at the window.

## Test

```sh
node --test computer-use/server.test.mjs
```

`computerUse.test.ts` and `ComputerUseSection.browser.test.tsx` run in a prepared T3 Code checkout, next to the files they test.
