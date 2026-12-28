<p align="center">
  <a href="https://github.com/oeirughrepuiohg/relay">
    <img src="./icons/192.png" width="80" height="80" alt="Relay logo" />
  </a>
</p>

<h1 align="center">Relay</h1>

Unofficial desktop fork of [T3 Code](https://github.com/pingdotgg/t3code). Independent of T3 Tools, Inc. and neither endorsed nor maintained by them.

## What’s different from T3 Code?

- Expand an edit in chat to see changed lines, even when only a saved checkpoint is available.
- See lines added/removed per thread in the sidebar.
- Discover computers on your Tailscale network automatically and manage connections and agent access in [Machines](#machines).
- Check machine status from the menu bar or system tray, and open alerts directly into a troubleshooting thread.
- Let Claude and other cloud agents see and message your sessions, [without a T3 account](#cloud-apps).
- Sync themes and light/dark mode across machines via the [optional hub](#optional-hub-service).
- Claude no longer waits on a stuck MCP tool or a long subagent: after two minutes it moves to the background and Claude carries on. Set `CLAUDE_AUTO_BACKGROUND_TASKS` to `0` in Claude's provider environment variables to turn this off.
- Automatic telemetry and crash reporting to T3 are disabled.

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
- **macOS** — Not notarized by Apple. Use the optional Relay installer for in-app updates, or update manually. When prompted, allow access to **t3code Safe Storage** so your saved environments load. If you decline, quit Relay before adding connections to avoid losing the existing list.

## Privacy

Automatic telemetry, analytics, crash reporting, connection tracing, and agent feedback to T3 are disabled, even when sharing config storage with T3 Code. Local diagnostics export and optional user-configured OpenTelemetry remain available.

## Machines

When Tailscale is running, Relay discovers computers and servers on your tailnet (skipping phones, tablets, and exit nodes), shows their status in the sidebar, tray menu, and **Settings → Machines**, and links them to your saved environments.

- **Connect all online** installs or starts remote servers using your local SSH credentials (you can review and deselect machines first).
- **Pair device** creates a one-time link for a phone or browser. To pair this desktop, enable **Tailscale HTTPS** or **Network access** in **Server & Routes** first.
- **Agent links** grants agents on one machine access to others, with optional reverse links.
- **Monitoring match** (in **Server & Routes**) lets you fix an automatic match manually if a machine maps to the wrong environment.
- **Investigate** starts a thread with the alert and machine readings included, and asks the agent to diagnose without changing anything. You choose the model and permissions.
- **Dismiss** hides an alert in the Machines tab and the sidebar on this device. It comes back if the problem clears and returns or becomes critical, and **Show dismissed alerts** brings it back sooner.

### Optional hub service

If a linked computer's address changes, choose **Update link** on its row. It keeps the link and its access instead of making you forget it and link again.

Machines works without a server. For alerts while your desktops are closed, health readings, theme sync or an MCP machine registry, open **Settings → Machines → Set up hub** in Relay to scan your tailnet, connect to an existing hub, or host one on any always-on macOS, Linux, or Windows computer. See the [Relay Machines hub guide](machines/service/README.md) for standalone CLI and Docker setup.

## Cloud apps

Cloud agents such as Claude can list, read, start and message your sessions. This needs [Tailscale](https://tailscale.com) on the computer running Relay.

1. Turn on **Cloud apps** in **Settings → Machines → Server & Routes**. The first time, a Tailscale admin approves public addresses in the browser, and Linux may ask for your password.
2. Choose the app and what it may do, then follow the steps to connect it. **Read only** can't change anything. **Supervised** can also message, start and schedule sessions, which ask you before risky steps.

Claude Duet can use it too, once it's connected in your Claude account.

- **What is public:** only the agent tools and their sign-in, through Tailscale Funnel. The rest of Relay stays private, and every app needs a one-time code from you. The computer's Tailscale name becomes public.
- **Linked computers:** an app also reaches computers this one is linked to, with no more access than you gave the app or the link. Setup lists them.
- **When it works:** while Relay is open and the computer is awake. The address belongs to Relay's own process, so it goes away when Relay quits or crashes.
- **Port 443:** Claude only connects on port 443. If Relay's own Tailscale HTTPS address is there, Relay offers to move it to another port and restart. Devices that use the old address then need the new one. If another program uses the port, Relay leaves it alone and asks you to move it.
- **App names:** messages an app sends show the name it signed in with. Any app can pick any name, so check the site the sign-in page says it returns to before you enter a code.
- **Removing an app:** revoke it in **Settings → Sharing & access**. Scheduled tasks it made keep running until you delete them. Turning Cloud apps off closes the address for all apps.
- **Linux permission:** Relay asks to make your user account Tailscale's operator. That lasts until you undo it with `sudo tailscale set --operator=`, and it lets anything you run change Tailscale settings, including coding agents with full access.

On a computer that runs the T3 Code background service instead of Relay, run `node machines/cloudAgentsService.ts run` (Node 24 or newer) to open the address for as long as it runs, and `node machines/cloudAgentsService.ts code` to get the code an app asks for. Tailscale's port 443 must be free there.

What an app reads goes to its provider.

## Building from source

Relay is distributed as patches against the upstream commit in `upstream`, applied and branded via `brand.py`. See the [desktop workflow](.github/workflows/desktop.yml) for exact commands and tool versions.

## License

MIT. See [LICENSE](LICENSE) for upstream attribution.
