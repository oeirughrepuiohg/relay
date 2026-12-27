<p align="center">
  <a href="https://github.com/oeirughrepuiohg/relay">
    <img src="./icons/192.png" width="80" height="80" alt="Relay logo" />
  </a>
</p>

<h1 align="center">Relay</h1>

Unofficial desktop fork of [T3 Code](https://github.com/pingdotgg/t3code). Independent of T3 Tools, Inc. and neither endorsed nor maintained by them.

## What’s different from T3 Code?

- Expand an edit in chat to see exactly which lines changed, even when only a saved checkpoint is available.
- See how many lines each thread added or removed right in the sidebar.
- Find computers on your Tailscale network automatically and manage connections and agent access in [Machines](#machines).
- Check machine status from the menu bar or system tray. Open an alert to start a troubleshooting thread with the relevant readings already included.
- Sync themes and light or dark mode across computers with the [optional hub](#optional-hub-service).
- Relay disables automatic analytics and crash reports to T3. You can still [export diagnostics](#privacy) yourself.

## Downloads

Check [nightly releases](https://github.com/oeirughrepuiohg/relay/releases) for available downloads. Each build targets the following packages.

| Desktop | x64 | ARM64 |
| --- | --- | --- |
| macOS | Intel DMG and ZIP (experimental) | Apple Silicon DMG (experimental) and ZIP |
| Windows | EXE (experimental) | EXE (experimental) |
| Linux | AppImage and DEB (experimental) | AppImage and DEB (experimental) |

The Linux x64 AppImage and Apple Silicon ZIP are the established builds. Other packages are experimental until installation, updates and Machines have been verified on that hardware. If one build fails, the others can still ship. Windows and macOS each need both architectures for their shared update feed. If either is missing, download the matching package manually.

Quit other desktop instances before starting Relay. They may share settings and URL handlers.

- **Windows** — The installer is unsigned and may trigger a SmartScreen warning. These builds use the native Windows backend and omit the bundled Linux runtime for WSL.
- **Debian and Ubuntu** — Install the matching `.deb` package with `sudo apt install ./Relay-VERSION-ARCH.deb`. In-app nightly updates install through `dpkg`/`apt`, or you can install a newer `.deb` the same way.
- **AppImage** — Keep the file writable for nightly updates.
- **macOS** — The current build is ad-hoc signed and hasn’t been notarized by Apple. Use the optional Relay installer for in-app updates or install updates manually.

Mac builds after nightly 6833 use the same macOS Keychain storage name as T3 Code to read the shared connection catalog. macOS may ask you to allow Relay to access **t3code Safe Storage**. If you decline, your saved environments may appear missing. Quit Relay before adding connections if you want to keep the existing catalog.

The source is MIT licensed. See LICENSE for upstream attribution.

## Privacy

Relay disables automatic telemetry, usage analytics, crash reporting, connection tracing, and agent feedback to T3's servers, even when sharing configuration storage with an existing T3 Code installation. Saved upstream preferences on disk are left unchanged. Local diagnostics and optional user-configured OpenTelemetry export remain available, and reports leave your machine only when you explicitly export a file or open an issue yourself.

## Machines

Relay Machines works automatically over local Tailscale with zero setup. When Tailscale is running on your desktop, Relay discovers computers and servers on your tailnet (excluding phones, tablets, and external exit nodes), shows their online status in the sidebar, tray menu, and **Settings → Machines**, and matches them to your connected environments so you can connect and link agents directly.

The Relay status icon shows machine counts and any active alerts. The desktop preference for staying in the status area is independent of any monitoring service. Use **Open Relay** to return or **Quit Relay** to stop the desktop client. The menu refreshes every minute. Active thread counts come from connected environments with matching hostnames or Tailscale addresses.

Open **Settings → Machines** or choose **Manage machines** from the sidebar. Expand a machine for **Server & Routes** or **Agent links**. Health readings and alerts appear directly in the list. On wider windows, **Topology** shows the connections between machines.

Relay matches monitoring records to SSH routes, saved addresses, Tailscale IPs and hostnames. It remembers unique matches on this desktop by machine ID and environment ID. Use **Monitoring match** inside **Server & Routes** to correct a match. Ambiguous addresses appear in the list so you can choose a machine or **Monitor only**. Changing this association does not grant access or delete a saved connection.

- **Add machine** shows discovered Tailscale computers and manual connection options. **Connect all online** opens an SSH account review. Deselect any machines you want to leave out. Confirming can install or start a remote server using your local SSH credentials.
- **Pair device** creates a one-time link for a phone or browser. Pick the machine when prompted. For this desktop, first enable **Tailscale HTTPS** or **Network access** in **Server & Routes**. Scan the QR code from a device that can reach that address. A remote machine without an advertised address provides a code to use with its server address. Review or revoke access under **Paired devices & links**.
- The switch on a saved machine turns automatic connection on or off for this desktop. Turning it off disconnects the machine.
- **Agent links** lets you grant agents on the selected machine access to others. Choose destinations and permissions, optionally link back where supported, and review or revoke links here.
- **Sync theme across machines** (in **Settings → Appearance**) syncs your selected theme, light/dark color scheme, split light/dark pairing, and custom themes through the optional Relay Machines hub (`/theme`). It has both a global toggle (off by default) to turn theme syncing on or off across all machines and per-device toggles for this desktop and other registered machines. Enabling sync on a desktop adopts the hub's theme while preserving any local-only custom themes.

**Investigate** opens a dialog to pick the model and permissions (defaulting to the model and permissions configured in Settings) and starts a thread with the selected alert and relevant machine readings. It uses the default scratch workspace and asks for read-only diagnosis. Sidebar alert notifications can be dismissed without hiding the alert from the Machines list. Opening Machines alone never starts a thread. Existing sidebar resource warnings also offer Investigate without requiring a monitoring service.

### Optional hub service

For 24/7 alerting when desktops are closed, non-T3 disk/RAM/CPU health history, theme syncing, and a fleet MCP registry for agents, you can optionally run the `machines/service` hub on an always-on tailnet host and create `~/.config/relay/machines.json` with its URL. Keep this file private and outside the repository.

```json
{"url":"http://monitor:8765/machines"}
```

When configured, Relay uses the hub's health reports and merges any additional local Tailscale computers not yet registered in the hub. If the hub is temporarily unreachable, Relay gracefully falls back to local Tailscale discovery instead of hiding your machines. The service must be reachable without interactive sign-in.

On the Linux host, open `machines/service`, set `TS_IP` to its Tailscale IPv4 address in a private `.env` and run `docker compose up -d --build`. Set `NTFY_URL` there if you use ntfy. Data lives in `/srv/relay-machines`. The service uses the local Tailscale socket to check caller identity and defaults to the owner's devices. Keep the endpoint on the tailnet.

Schedule `python3 report.py --hub http://monitor:8765` on each monitored machine every five minutes, replacing `monitor` with the host name. Add `--full` hourly for inventory. Agents connect through `/mcp`. The desktop only needs `/machines` (and `/theme` if you enable theme sync).

## Building from source

The source is distributed as a patch against the exact upstream Git commit in `upstream`. The desktop workflow checks out that source, applies the Relay patches and support files, runs `brand.py` and builds Electron packages from source. See the [desktop workflow](.github/workflows/desktop.yml) for build commands and tool versions.
