<p align="center">
  <a href="https://github.com/oeirughrepuiohg/relay">
    <img src="./icons/192.png" width="80" height="80" alt="Relay logo" />
  </a>
</p>

<h1 align="center">Relay</h1>

Unofficial desktop fork of [T3 Code](https://github.com/pingdotgg/t3code). Independent of T3 Tools, Inc. and neither endorsed nor maintained by them.

## What’s different from T3 Code?

**See what a thread changed.** Line counts sit next to each thread, and edits in chat expand to the changed lines, even when only a saved checkpoint is available.

![A thread with an edit expanded in chat, and lines added and removed next to each thread in the sidebar](docs/edits.png)

**Watch your other computers.** Relay finds machines on your Tailscale network, shows their status in the app, menu bar or system tray, and can start a thread to investigate an alert. See [Machines](#machines).

![The Machines settings page with disk and memory alerts and an Investigate button](docs/machines.png)

**Let cloud agents in, without a T3 account.** Claude and other cloud agents you approve can see and message your sessions. See [Cloud apps](#cloud-apps).

![The Cloud apps switch turned on, with the address apps connect to](docs/cloud-apps.png)

**Let agents use Mac apps.** Claude can see, click and type in native apps, asking first or with full access, once you turn it on. See [Computer use](#computer-use).

![The Computer use settings: a switch, the access choice and an Install button for Peekaboo](docs/computer-use.png)

Also:

- The hold-to-quit popup fades in and out, with a progress bar showing how long to hold.
- Themes and light/dark mode can sync across machines through the [optional hub](#optional-hub-service).
- Claude no longer waits on a stuck MCP tool or a long subagent. After two minutes it moves to the background and Claude carries on. Set `CLAUDE_AUTO_BACKGROUND_TASKS=0` in Claude’s provider environment variables to turn this off.
- Nothing is reported to T3: telemetry, analytics, crash reports, connection tracing and agent feedback are off, even when sharing settings with T3 Code. Local diagnostics export and your own OpenTelemetry setup still work.

Screenshots use demo data.

## Downloads

Download packages from [nightly releases](https://github.com/oeirughrepuiohg/relay/releases).

| Desktop | x64 | ARM64 |
| --- | --- | --- |
| macOS | Intel DMG and ZIP (experimental) | Apple Silicon DMG (experimental) and ZIP |
| Windows | EXE (experimental) | EXE (experimental) |
| Linux | AppImage and DEB (experimental) | AppImage and DEB (experimental) |

Only the Linux x64 AppImage and Apple Silicon ZIP are established builds; the others are experimental. If an auto-update is missing for your platform, download the package manually from the release page.

Quit other desktop instances before starting Relay. They may share settings and URL handlers.

- **Windows** — Unsigned installer (may trigger SmartScreen). Uses the native Windows backend and omits the bundled WSL Linux runtime.
- **Debian / Ubuntu** — Install with `sudo apt install ./Relay-VERSION-ARCH.deb`. Nightly updates install in-app.
- **AppImage** — Keep the file writable for nightly updates.
- **macOS** — Not notarized by Apple, so update by downloading the new package. When prompted, allow access to **t3code Safe Storage** so your saved environments load. If you decline, quit Relay before adding connections to avoid losing the existing list.

## Machines

When Tailscale is running, Relay discovers computers and servers on your tailnet (skipping phones, tablets, and exit nodes), shows their status in the sidebar, tray menu, and **Settings → Machines**, and links them to your saved environments.

- **Connect all online** installs or starts remote servers using your local SSH credentials (you can review and deselect machines first).
- **Pair device** creates a one-time link for a phone or browser. To pair this desktop, enable **Tailscale HTTPS** or **Network access** under this device first.
- **Agent access** lets agents on one machine use others, with optional reverse links. If a linked computer’s address changes, **Update link** on its row keeps the link and its access.
- **Health readings come from** (under a machine's **Advanced**) lets you fix an automatic match manually if a machine maps to the wrong environment.
- **Investigate** starts a thread with the alert and machine readings included, and asks the agent to diagnose without changing anything. You choose the model and permissions.
- **Dismiss** hides an alert in the Machines tab and the sidebar on this device. It comes back if the problem clears and returns or becomes critical, and **Show dismissed alerts** in the Machines page's **⋯** menu brings it back sooner.

### Optional hub service

Machines works without a server. For alerts while your desktops are closed, health readings, theme sync or an MCP machine registry, open **Settings → Machines → Set up hub** in Relay to scan your tailnet, connect to an existing hub, or host one on any always-on macOS, Linux, or Windows computer. See the [Relay Machines hub guide](machines/service/README.md) for standalone CLI and Docker setup.

## Computer use

Agents can use Mac apps in the background, or take over the screen for apps that need it. [Peekaboo](https://github.com/openclaw/Peekaboo) does the seeing and clicking. Needs macOS 15 or later.

1. Turn on **Computer use** in **Settings → Tools**, and choose the access:
   - **Ask first:** Claude asks before it uses each app, and again before it takes over the screen. Other agents can't use apps.
   - **Full access:** any agent can use apps and the screen without asking.
2. Press **Install** next to Peekaboo. Relay downloads it from Peekaboo's GitHub releases, checks it and opens it.
3. Allow Screen Recording, Accessibility and Event Synthesizing in Peekaboo's **Permissions…** window.
4. Start a new thread.

Terminals, code editors, browsers, password managers, Finder, System Settings and Relay stay off limits either way. Those limits don't bind an agent with shell access, which can run `peekaboo` itself, so quit Peekaboo when you don't need it. [More about the rules and limits](computer-use/README.md).

## Cloud apps

Cloud agents such as Claude can list, read, start and message your sessions. This needs [Tailscale](https://tailscale.com) on the computer running Relay.

1. Turn on **Cloud apps** in **Settings → Machines**, under this device. The first time, a Tailscale admin approves public addresses in the browser, and Linux may ask for your password.
2. Choose the app and what it may do, then follow the steps to connect it. **Read only** can't change anything. **Supervised** can also message, start and schedule sessions, which ask you before risky steps. Setup starts on **Auto**, which asks less.

Claude Duet can use it too, once it's connected in your Claude account.

To connect an app to another computer, such as one without a screen, turn on Cloud apps there first. Then, in Relay on this computer, open that computer in **Settings → Machines** and, in its **⋯** menu, choose **Use in another app (MCP)**. Relay finds its public address through Tailscale and gives you the code. Both computers need to be on the same tailnet.

- **What is public:** only the agent tools and their sign-in, through Tailscale Funnel. The rest of Relay stays private, and every app needs a one-time code from you. The computer's Tailscale name becomes public.
- **Linked computers:** an app also reaches computers this one is linked to, with no more access than you gave the app or the link. Setup lists them.
- **When it works:** while Relay is open and the computer is awake. The address belongs to Relay's own process, so it goes away when Relay quits or crashes.
- **Port 443:** Claude only connects on port 443. If Relay's own Tailscale HTTPS address is there, Relay offers to move it to another port and restart. Devices that use the old address then need the new one. If another program uses the port, Relay leaves it alone and asks you to move it.
- **App names:** messages an app sends show the name it signed in with. Any app can pick any name, so check the site the sign-in page says it returns to before you enter a code.
- **Removing an app:** revoke it in **Settings → Machines**. Scheduled tasks it made keep running until you delete them. Turning Cloud apps off closes the address for all apps.
- **Linux permission:** Relay asks to make your user account Tailscale's operator. That lasts until you undo it with `sudo tailscale set --operator=`, and it lets anything you run change Tailscale settings, including coding agents with full access.

On a computer that runs the T3 Code background service instead of Relay, run `node machines/cloudAgentsService.ts run` (Node 24 or newer) to open the address for as long as it runs, and `node machines/cloudAgentsService.ts code` to get the code an app asks for. Tailscale's port 443 must be free there.

What an app reads goes to its provider.

## Building from source

Relay is distributed as patches and added files against the upstream commit in `upstream`, then branded by `brand.py`. `tree.py` puts them together, on macOS and Linux with Python 3.11 or newer. See the [desktop workflow](.github/workflows/desktop.yml) for the build commands and tool versions.

```sh
python3 tree.py assemble ../relay-tree    # a new folder with the full source, including Relay's tests
python3 tree.py check ../relay-tree       # type check and tests for what Relay changes
python3 tree.py save ../relay-tree        # write your edits back to the patches and added files
```

`check` needs `vp install` in the folder first, and Chromium: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`.

On a Mac, two of upstream's Claude process tests time out, because macOS hides the environment of Apple's own `sleep`. They pass with another `sleep` first in `PATH`, such as the one from GNU coreutils.

`save` puts an edit in the last patch that touches the file. For a file no patch touches yet, name one with `--into settings`. To see edits you haven't saved, run `git diff refs/relay/branded` in the folder. Nothing is written unless the result assembles to exactly the folder you edited.

To move to a newer upstream commit, start from a freshly assembled folder:

1. `python3 tree.py rebase ../relay-tree COMMIT`. If a patch conflicts, fix the files in the folder, `git add` them and run `git rebase --continue` there, until the rebase is done.
2. `python3 tree.py save ../relay-tree` updates the patches, the added files and `upstream`, then runs `brand.py`. If `brand.py` fails, fix it and assemble into a new folder.
3. Run `vp install` and `check` in the folder.

## License

MIT. See [LICENSE](LICENSE) for upstream attribution.
