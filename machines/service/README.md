# Relay Machines hub

An optional service for any always-on **macOS, Linux, or Windows** host on your tailnet. It adds:

- Alerts while your desktops are closed
- Disk, memory, and load readings from each machine
- Theme sync between Relay desktops
- A machine registry for agents over MCP

Keep the hub on your tailnet. It binds to your Tailscale IP automatically, identifies callers through Tailscale (local socket or CLI), and allows only the owner's devices by default.

## Easiest setup: directly inside Relay

Open **Settings → Machines → Set up hub** (or **Settings → Appearance → Theme sync → Set up hub**):

- **Find on Tailscale** scans your tailnet for a running hub and connects in one click.
- **Host hub on this device** installs a native background service (macOS LaunchAgent, Linux `systemd --user` service, or Windows Scheduled Task) so alerts and theme sync keep running even when Relay is closed, and automatically reports this host's own metrics.
- **Connect by address** connects to any hostname, Tailscale IP, or URL and writes `~/.config/relay/machines.json` for you.
- **Health reporting** can be enabled on any desktop connected to a remote hub with one click.

## Standalone CLI setup (macOS, Linux, Windows)

Requires [Tailscale](https://tailscale.com) running on the host and either [uv](https://docs.astral.sh/uv) or Python 3.10+.

```sh
uv tool install "git+https://github.com/oeirughrepuiohg/relay.git#subdirectory=machines/service"
relay-machines install
```

This auto-detects the host's Tailscale IP, installs and starts the background service (`launchd` / `systemd --user` / Windows Scheduled Task), and enables self-reporting for the host.

- Optional push alerts via ntfy: `relay-machines install --ntfy-url https://ntfy.example.com/relay-machines`
- Check status / stop / remove: `relay-machines status`, `relay-machines stop`, `relay-machines uninstall`
- On headless Linux servers, run `loginctl enable-linger $USER` so the user service stays running after logout.

## Docker Compose (Linux servers)

In `machines/service/`, run:

```sh
docker compose up -d --build
```

The Tailscale IP is auto-detected from `/var/run/tailscale` and data is stored in a named `relay-machines-data` volume. You can still override `TS_IP`, `HUB_PORT`, `DATA_DIR`, or `NTFY_URL` in `.env` if needed.

## Report from other machines

On any Linux, macOS, or Windows machine without Relay installed (uses Python 3.9+ stdlib only):

- **Scheduled background reporter**:

  ```sh
  uv tool install "git+https://github.com/oeirughrepuiohg/relay.git#subdirectory=machines/service"
  relay-machines install-reporter --hub http://monitor:8765
  ```

- **Or run `report.py` directly from the hub** (every 5 minutes, and hourly with `--full`):

  ```sh
  # macOS / Linux
  curl -fsSL http://monitor:8765/report.py -o report.py
  python3 report.py --hub http://monitor:8765

  # Windows PowerShell
  irm http://monitor:8765/report.py -OutFile report.py
  python report.py --hub http://monitor:8765
  ```

## Connect Relay & agents

- **Relay desktops**: open **Settings → Machines → Set up hub** and click **Scan tailnet** (or manually write `{"url":"http://monitor:8765/machines"}` to `~/.config/relay/machines.json`). If the hub is down, Relay falls back to local Tailscale discovery.
- **Theme sync**: turn on **Sync theme across machines** in **Settings → Appearance**. Your local-only custom themes are kept.
- **Agents (MCP)**: point your MCP client at `http://monitor:8765/mcp` (or copy it from **Settings → Machines**).
