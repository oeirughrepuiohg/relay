"""MCP server exposing the device registry to agents."""

from __future__ import annotations

import shlex
import time
from typing import Any

from mcp.server.mcpserver import MCPServer

from . import tailnet
from .health import ALWAYS_ON_TAG, Health
from .notify import notify
from .store import NOTE_CATEGORIES, Store

INSTRUCTIONS = f"""\
Registry of the user's machines on their Tailscale tailnet, all reachable over SSH.

- Start with list_devices to see what exists, then get_device for the full description and notes.
- `description` is written by the user: treat it as authoritative and do not overwrite it unless asked.
- Notes are the shared memory for agents. When you learn something durable about a machine
  (what is installed, what it is for, config locations, quirks, problems), record it with add_note.
  Check existing notes first and update_note instead of duplicating. Categories: {", ".join(NOTE_CATEGORIES)}.
- Use the `ssh` field from get_device to connect with your own shell. probe_device runs a fixed
  read-only inventory over ssh, handy before writing notes.
- tailnet_status shows tailnet peers, including ones not yet registered.
- Machines running the reporter push health every 5 minutes and inventory hourly. Use device_health
  for the latest snapshot (disks, containers, failed units, installed apps/packages), active_alerts
  for current problems, and recent_events for what changed (alerts, recoveries, installs/removals).
  Prefer these over ssh when they answer the question.
- Devices tagged `always-on` alert when they stop reporting.
"""

mcp = MCPServer("relay-machines", instructions=INSTRUCTIONS)
store = Store()
health = Health(store.path.parent, notify)


def _ago(ts: int | None) -> str | None:
    if ts is None:
        return None
    s = int(time.time()) - ts
    return f"{s}s ago" if s < 120 else f"{s // 60}m ago" if s < 7200 else f"{s // 3600}h ago" if s < 172800 else f"{s // 86400}d ago"


def _view(dev: dict[str, Any], tail: dict[str, Any], full: bool) -> dict[str, Any]:
    t = tailnet.match(dev, tail)
    out = {
        "name": dev["name"],
        "description": dev["description"],
        "tags": dev["tags"],
        "os": dev.get("os") or (t or {}).get("os"),
        "ssh": shlex.join(tailnet.ssh_target(dev, t)),
        "online": t["online"] if t else None,
        "tailscale_ips": t["ips"] if t else [],
    }
    out["last_report"] = _ago(health.last_report_at(dev["name"]))
    out["active_alerts"] = [a["message"] for a in health.active_alerts(dev["name"])]
    if full:
        out.update(host=dev["host"], ssh_user=dev["ssh_user"], ssh_port=dev["ssh_port"],
                   last_seen=(t or {}).get("last_seen"), notes=dev["notes"], updated_at=dev["updated_at"])
    else:
        out["note_count"] = len(dev["notes"])
    return out


@mcp.tool()
def list_devices(tag: str | None = None) -> list[dict[str, Any]]:
    """List registered devices with description, tags, online state and ssh command. Optionally filter by tag."""
    tail = tailnet.peers()
    devs = store.list()
    if tag:
        devs = [d for d in devs if tag.lower() in (t.lower() for t in d["tags"])]
    return [_view(d, tail, full=False) for d in devs]


@mcp.tool()
def get_device(name: str) -> dict[str, Any]:
    """Full details for one device, including all agent notes (with ids for update_note/delete_note)."""
    return _view(store.get(name), tailnet.peers(), full=True)


@mcp.tool()
def search_devices(query: str) -> list[dict[str, Any]]:
    """Case-insensitive substring search over device names, descriptions, tags and notes."""
    return store.search(query)


@mcp.tool()
def add_device(name: str, host: str | None = None, description: str = "", tags: list[str] | None = None,
               ssh_user: str | None = None, ssh_port: int = 22, os: str | None = None) -> dict[str, Any]:
    """Register a device. `host` defaults to `name` (a MagicDNS hostname works); may also be a 100.x IP."""
    return store.add(name, host, description=description, tags=tags or [], ssh_user=ssh_user, ssh_port=ssh_port, os=os)


@mcp.tool()
def update_device(name: str, host: str | None = None, description: str | None = None, tags: list[str] | None = None,
                  ssh_user: str | None = None, ssh_port: int | None = None, os: str | None = None) -> dict[str, Any]:
    """Change device fields. Only provided fields change. Don't rewrite the user's description unless asked."""
    return store.update(name, host=host, description=description, tags=tags, ssh_user=ssh_user, ssh_port=ssh_port, os=os)


@mcp.tool()
def remove_device(name: str) -> str:
    """Delete a device and all its notes. Only do this when the user asks."""
    store.remove(name)
    return f"removed {name}"


@mcp.tool()
def add_note(device: str, text: str, category: str = "other", author: str | None = None) -> dict[str, Any]:
    """Record a durable fact about a device: software installed, what it's used for, config paths, quirks, issues.
    category: software | purpose | config | hardware | issue | other. author: optional agent/session label."""
    return store.add_note(device, text, category, author)


@mcp.tool()
def update_note(device: str, note_id: str, text: str | None = None, category: str | None = None) -> dict[str, Any]:
    """Edit an existing note (prefer this over adding a duplicate when facts change)."""
    return store.update_note(device, note_id, text, category)


@mcp.tool()
def delete_note(device: str, note_id: str) -> str:
    """Delete a note that is wrong or obsolete."""
    store.delete_note(device, note_id)
    return f"deleted note {note_id}"


@mcp.tool()
def tailnet_status() -> list[dict[str, Any]]:
    """All peers on the tailnet (from local `tailscale status`) and whether each is registered here."""
    tail = tailnet.peers()
    registered = {}
    for d in store.list():
        if (t := tailnet.match(d, tail)) is not None:
            registered[id(t)] = d["name"]
    unique = {id(info): info for info in tail.values()}
    out = [{**info, "registered_as": registered.get(key)} for key, info in unique.items()]
    return sorted(out, key=lambda p: p["hostname"].lower())


@mcp.tool()
def probe_device(name: str) -> str:
    """SSH in (non-interactive, key auth only) and run a fixed read-only inventory: OS, uptime, disk,
    running services, containers, listening ports. Does not save anything; use add_note for findings."""
    return tailnet.probe(store.get(name))


@mcp.tool()
def device_health(name: str, include_inventory: bool = False) -> dict[str, Any]:
    """Latest reporter snapshot for a device: OS, uptime, load, memory, disks, failed systemd units,
    containers, SMART status, active alerts. include_inventory adds installed apps/packages, services, ports."""
    dev = store.get(name)
    rep = health.latest(dev["name"])
    if rep is None:
        return {"device": dev["name"], "error": "no reports yet; reporter not installed? use probe_device or ssh"}
    rep = dict(rep)
    if not include_inventory:
        inv = rep.pop("inventory", None)
        if inv:
            rep["inventory_summary"] = {k: len(v) for k, v in inv.items()}
    rep["received"] = _ago(rep.get("received_at"))
    rep["active_alerts"] = health.active_alerts(dev["name"])
    return rep


@mcp.tool()
def active_alerts() -> list[dict[str, Any]]:
    """Current unresolved problems across all devices (disk full, failed units, stopped containers, silent devices)."""
    return health.active_alerts()


@mcp.tool()
def recent_events(device: str | None = None, limit: int = 30, kind: str | None = None) -> list[dict[str, Any]]:
    """Event log, newest first. kind: alert | resolved | change (installed/removed software) | seen."""
    if device:
        device = store.get(device)["name"]
    evs = health.events(device, limit, (kind,) if kind else None)
    for e in evs:
        e["when"] = time.strftime("%Y-%m-%d %H:%M", time.localtime(e["ts"]))
    return evs


@mcp.tool()
def forget_container(device: str, container: str) -> str:
    """Stop alerting about a container that was removed or stopped on purpose."""
    health.forget_container(store.get(device)["name"], container)
    return f"no longer tracking {container} on {device}"


@mcp.prompt()
def devices_overview() -> str:
    """Summary of every device: description, status, alerts and notes, to load as context."""
    lines = []
    tail = tailnet.peers()
    for d in store.list():
        v = _view(d, tail, full=False)
        state = "online" if v["online"] else "offline" if v["online"] is False else "unknown"
        lines.append(f"## {d['name']} ({v['os'] or '?'}, {state}, last report {v['last_report'] or 'never'})")
        lines.append(d["description"] or "(no description)")
        lines.append(f"ssh: {v['ssh']}  tags: {', '.join(d['tags']) or '-'}")
        for a in v["active_alerts"]:
            lines.append(f"ALERT: {a}")
        for n in d["notes"]:
            lines.append(f"- [{n['category']}] {n['text']}")
        lines.append("")
    return "\n".join(lines)


def always_on(name: str) -> bool:
    try:
        return ALWAYS_ON_TAG in store.get(name)["tags"]
    except Exception:  # noqa: BLE001
        return False
