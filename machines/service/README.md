# Relay Machines hub

An optional service for an always-on Linux host on your tailnet. It adds:

- Alerts while your desktops are closed
- Disk, memory and load readings from each machine
- Theme sync between desktops
- A machine registry for agents over MCP

Keep the hub on your tailnet. It identifies callers through the local Tailscale socket and allows only the owner's devices by default.

The examples below use `monitor` as the hub's hostname. Replace it with yours.

## 1. Start the hub

In this directory, create `.env` with the host's Tailscale IPv4 address:

```sh
TS_IP=100.x.y.z
# Optional: send alerts to an ntfy topic
# NTFY_URL=https://ntfy.example.com/relay-machines
```

Then start it:

```sh
docker compose up -d --build
```

Data is stored in `/srv/relay-machines`.

## 2. Report from each machine

Copy `report.py` to each Linux or macOS machine you want to monitor. It needs Python 3.9 or newer and no other packages. Schedule it every five minutes:

```sh
python3 report.py --hub http://monitor:8765
```

Run it hourly with `--full` to include installed apps, packages and listening ports.

## 3. Connect Relay

On each desktop, create `~/.config/relay/machines.json`:

```json
{"url":"http://monitor:8765/machines"}
```

The URL must be reachable without an interactive sign-in. If the hub is down, Relay falls back to local Tailscale discovery.

To sync themes, turn on **Sync theme across machines** in **Settings → Appearance**. Your local-only custom themes are kept.

Agents can use the registry at `http://monitor:8765/mcp`.
