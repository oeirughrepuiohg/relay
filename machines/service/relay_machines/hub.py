"""The hub: one HTTP service on the tailnet serving
  POST /report      reporter ingestion (machine identified by its Tailscale IP)
  GET  /machines    desktop discovery and monitoring
  GET  /health      hub identity and readiness check
  GET  /report.py   standalone cross-platform reporter script
  GET/PUT /theme    optional theme sync across Relay desktops
  /mcp              MCP over streamable HTTP for agents
  /                 web dashboard (view devices, edit descriptions/tags, prune notes)
Only tailnet nodes owned by allowed logins may connect (default: the hub node's owner).
"""

from __future__ import annotations

import asyncio
import html
import importlib.util
import json
import logging
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

import uvicorn
from mcp.server.transport_security import TransportSecuritySettings
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response

from . import server, tailnet, updater
from .health import ALWAYS_ON_TAG
from .store import HarnessError
from .theme_sync import (
    MAX_THEME_SYNC_BYTES,
    ThemeSyncConflictError,
    ThemeSyncStore,
    ThemeSyncValidationError,
)

log = logging.getLogger("relay-machines.hub")
mcp, store, health = server.mcp, server.store, server.health
theme_sync = ThemeSyncStore(store.path.parent)
_active_server: uvicorn.Server | None = None
_restart_requested = False


def _locate_report_script() -> Path | None:
    """Locate standalone report.py whether running from source, Docker, or installed wheel."""
    sibling = Path(__file__).resolve().parent.parent / "report.py"
    if sibling.is_file():
        return sibling
    spec = importlib.util.find_spec("report")
    if spec and spec.origin and Path(spec.origin).is_file():
        return Path(spec.origin)
    return None


def _load_report_module() -> Any | None:
    path = _locate_report_script()
    if path is None:
        return None
    spec = importlib.util.spec_from_file_location("relay_machines_report_standalone", path)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ---- access control -----------------------------------------------------
def _allowed_logins() -> set[str]:
    env = os.environ.get("ALLOWED_LOGINS")
    if env:
        return {x.strip().lower() for x in env.split(",") if x.strip()}
    st = tailnet.status()
    me = st.get("Self", {}).get("UserID")
    login = st.get("User", {}).get(str(me), {}).get("LoginName")
    if not login:
        raise SystemExit("cannot determine hub owner from tailscaled; set ALLOWED_LOGINS")
    return {login.lower()}


class TailnetGuard:
    """ASGI middleware: only allowed tailnet users get in. Stores the caller's node name in scope."""

    def __init__(self, app: Any, logins: set[str]):
        self.app, self.logins, self.cache = app, logins, {}

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        ip = (scope.get("client") or ("", 0))[0]
        hit = self.cache.get(ip)
        if hit is None or hit[1] < time.time():
            if ip in ("127.0.0.1", "::1"):  # the hub machine itself
                me = tailnet.status().get("Self", {})
                ts_ip = (me.get("TailscaleIPs") or [None])[0]
                who = tailnet.whois(ts_ip) if ts_ip else None
            else:
                who = tailnet.whois(ip)
            hit = (who, time.time() + 300)
            self.cache[ip] = hit
        who = hit[0]
        if not who or who["login"].lower() not in self.logins:
            log.warning("rejected %s (%s)", ip, who)
            return await Response("forbidden: not an allowed tailnet node\n", 403)(scope, receive, send)
        scope.setdefault("state", {})["node"] = who["name"]
        await self.app(scope, receive, send)


# ---- reporter ingestion ------------------------------------------------
def _device_for_node(node: str, report: dict[str, Any]) -> str:
    """Registry name for a reporting node; auto-registers unknown nodes."""
    tail = tailnet.peers()
    for d in store.list():
        if d["name"] == node or (t := tailnet.match(d, tail)) and (
            t["dns_name"].split(".")[0].lower() == node or t["hostname"].lower() == node
        ):
            if not d.get("os") or d["os"] != report.get("os"):
                store.update(d["name"], os=report.get("os"))
            return d["name"]
    store.add(node, node, os=report.get("os"), description="")
    store.add_note(node, "Auto-registered when its reporter first checked in. Ask the user for a description.", "other", "hub")
    return node


@mcp.custom_route("/health", methods=["GET"])
async def health_route(request: Request) -> Response:
    """Lightweight hub identity and readiness probe for Relay desktops."""
    self_device = _resolve_caller_device(request.scope["state"]["node"])
    info = tailnet.self_info() or {}
    return JSONResponse(
        {
            "ok": True,
            "service": "relay-machines",
            "version": 1,
            "package_version": updater.installed_version(),
            "install_mode": updater.install_mode(),
            "can_self_update": updater.can_self_update(),
            "updating": updater.is_updating(),
            "hub_device": info.get("name"),
            "hub_dns": info.get("dns_name"),
            "self_device": self_device,
            "machines_count": len(store.list()),
            "alerts_count": len(health.active_alerts()),
            "theme_sync": True,
        },
        headers={"Cache-Control": "no-store"},
    )


def _schedule_server_restart(delay_seconds: float = 0.3) -> None:
    global _restart_requested
    _restart_requested = True

    def _trigger() -> None:
        time.sleep(delay_seconds)
        if _active_server is not None:
            _active_server.should_exit = True

    threading.Thread(target=_trigger, daemon=True).start()


@mcp.custom_route("/update", methods=["POST"])
async def update_route(request: Request) -> Response:
    """Self-update the hub package from the official Relay repository and restart in place."""
    raw = await request.body()
    ref: str | None = None
    if raw:
        try:
            body = json.loads(raw)
        except ValueError:
            return JSONResponse({"ok": False, "error": "invalid json"}, 400)
        if not isinstance(body, dict):
            return JSONResponse({"ok": False, "error": "expected json object"}, 400)
        raw_ref = body.get("ref")
        if raw_ref is not None and not isinstance(raw_ref, str):
            return JSONResponse({"ok": False, "error": "ref must be a string"}, 400)
        ref = raw_ref
    try:
        result = await asyncio.to_thread(updater.perform_update, ref)
    except updater.UpdateInProgressError as exc:
        return JSONResponse({"ok": False, "error": str(exc), "updating": True}, 409)
    except updater.UpdateError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, 400)
    except Exception as exc:  # noqa: BLE001
        log.exception("hub update failed")
        return JSONResponse({"ok": False, "error": str(exc)}, 500)
    _schedule_server_restart()
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@mcp.custom_route("/report.py", methods=["GET"])
async def report_script_route(request: Request) -> Response:
    """Serve the standalone stdlib-only reporter script so other machines can set up in one command."""
    path = _locate_report_script()
    if path is None:
        return PlainTextResponse("report.py not bundled with this hub installation\n", status_code=404)
    return PlainTextResponse(
        path.read_text(encoding="utf-8"),
        media_type="text/x-python; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


@mcp.custom_route("/report", methods=["POST"])
async def report(request: Request) -> Response:
    node = request.scope["state"]["node"]
    try:
        body = json.loads(await request.body())
    except ValueError:
        return JSONResponse({"error": "invalid json"}, 400)
    name = _device_for_node(node, body)
    return JSONResponse(health.ingest(name, body, server.always_on(name)))


@mcp.custom_route("/machines", methods=["GET"])
async def machines(request: Request) -> Response:
    """Only the fields needed by the desktop and status menu."""
    result = []
    tail = tailnet.peers()
    for device in store.list():
        view = server._view(device, tail, full=False)
        name = device["name"]
        rep = health.latest(name) or {}
        memory = rep.get("memory") or {}
        load = rep.get("load") or []
        disk = max(rep.get("disks") or [], key=lambda d: d["used_pct"], default=None)
        peer = tailnet.match(device, tail)
        ipv4 = next((ip for ip in view["tailscale_ips"] if ":" not in ip), None)
        result.append({
            "id": device["id"],
            "ssh": {"host": ipv4, "username": device.get("ssh_user"),
                    "port": device.get("ssh_port")} if ipv4 else None,
            "dns": peer["dns_name"] if peer else None,
            "name": name, "os": view["os"], "online": view["online"],
            "description": device.get("description") or None,
            "tags": list(device.get("tags") or []),
            "last_report": view["last_report"], "hostname": rep.get("hostname"),
            "load": load[0] if load else None, "ram": memory.get("total_gb"),
            "available": memory.get("available_gb"),
            "disk": {"mount": disk["mount"], "used": disk["used_pct"],
                     "free": disk["free_gb"]} if disk else None,
            "alerts": health.active_alerts(name),
        })
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


def _resolve_caller_device(node: str) -> str:
    """Read-only lookup of the caller's registered device name, falling back to its tailnet node name."""
    tail = tailnet.peers()
    for d in store.list():
        if d["name"] == node or (t := tailnet.match(d, tail)) and (
            t["dns_name"].split(".")[0].lower() == node or t["hostname"].lower() == node
        ):
            return d["name"]
    return node


def _theme_response_payload(record: dict[str, Any], self_device: str) -> dict[str, Any]:
    known = sorted({
        *(d["name"] for d in store.list()),
        *record.get("devices", {}).keys(),
        self_device,
    })
    return {
        **record,
        "self_device": self_device,
        "known_devices": known,
    }


@mcp.custom_route("/theme", methods=["GET", "PUT"])
async def theme_route(request: Request) -> Response:
    self_device = _resolve_caller_device(request.scope["state"]["node"])
    if request.method == "GET":
        return JSONResponse(
            _theme_response_payload(theme_sync.get(), self_device),
            headers={"Cache-Control": "no-store"},
        )
    raw_body = await request.body()
    if len(raw_body) > MAX_THEME_SYNC_BYTES:
        return JSONResponse({"error": "theme payload too large"}, 413)
    try:
        body = json.loads(raw_body)
    except ValueError:
        return JSONResponse({"error": "invalid json"}, 400)
    if not isinstance(body, dict) or ("state" not in body and "config" not in body):
        return JSONResponse({"error": "missing state or config field"}, 400)
    try:
        if "config" in body:
            record = theme_sync.update_config(body["config"])
        if "state" in body:
            record = theme_sync.put(
                body["state"],
                updated_by=self_device,
                expected_revision=body.get("expectedRevision"),
            )
    except ThemeSyncValidationError as exc:
        return JSONResponse({"error": str(exc)}, 400)
    except ThemeSyncConflictError as exc:
        return JSONResponse(
            _theme_response_payload(exc.current, self_device),
            409,
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse(
        _theme_response_payload(record, self_device),
        headers={"Cache-Control": "no-store"},
    )


# ---- dashboard -----------------------------------------------------------
E = html.escape
CSS = """
:root{--bg:#f7f7f5;--card:#fff;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e3e0;--ok:#1f8a4c;--warn:#b7791f;--crit:#c53030;--accent:#3557c5}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1d1d20;--fg:#ececef;--muted:#9a9aa2;--line:#2d2d31;--ok:#4cc38a;--warn:#e0a84a;--crit:#f06b6b;--accent:#8aa4ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}a{color:var(--accent);text-decoration:none}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}.muted{color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px;margin-top:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px;background:var(--muted)}
.dot.on{background:var(--ok)}.dot.off{background:var(--crit)}
.bar{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin:2px 0 6px}.bar>i{display:block;height:100%;background:var(--ok)}
.bar>i.warning{background:var(--warn)}.bar>i.critical{background:var(--crit)}
.alert{font-size:13px;padding:4px 8px;border-radius:6px;margin:4px 0;border-left:3px solid var(--warn);background:color-mix(in srgb,var(--warn) 10%,transparent)}
.alert.critical{border-color:var(--crit);background:color-mix(in srgb,var(--crit) 10%,transparent)}
.tag{font-size:12px;border:1px solid var(--line);border-radius:10px;padding:0 7px;margin-right:4px;color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
textarea,input[type=text]{width:100%;font:inherit;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 8px}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:6px;padding:4px 10px;cursor:pointer}
button.danger{color:var(--crit)}details summary{cursor:pointer;color:var(--muted)}code,pre{font-size:13px}
pre{background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:10px 12px;overflow-x:auto;margin:6px 0 12px}
"""


def page(title: str, body: str) -> HTMLResponse:
    return HTMLResponse(f"<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
                        f"<title>{E(title)}</title><style>{CSS}</style></head><body><main>{body}</main></body></html>")


def _disk_rows(rep: dict[str, Any] | None) -> str:
    out = ""
    for d in (rep or {}).get("disks", []):
        cls = "critical" if d["used_pct"] >= 97 else "warning" if d["used_pct"] >= 90 else ""
        out += (f"<div class=muted style='font-size:13px'>{E(d['mount'])} · {d['used_pct']}% · {d['free_gb']} GB free</div>"
                f"<div class=bar><i class='{cls}' style='width:{d['used_pct']}%'></i></div>")
    return out


def _alerts(name: str) -> str:
    return "".join(f"<div class='alert {a['level']}'>{E(a['message'])}</div>" for a in health.active_alerts(name))


@mcp.custom_route("/", methods=["GET"])
async def index(request: Request) -> Response:
    tail = tailnet.peers()
    cards = ""
    for d in store.list():
        v = server._view(d, tail, full=False)
        dot = "on" if v["online"] else "off" if v["online"] is False else ""
        rep = health.latest(d["name"])
        tags = "".join(f"<span class=tag>{E(t)}</span>" for t in d["tags"])
        cards += (f"<div class=card><div><span class='dot {dot}'></span><a href='/d/{E(d['name'])}'><b>{E(d['name'])}</b></a> "
                  f"<span class=muted style='font-size:13px'>{E(v['os'] or '')}</span></div>"
                  f"<div style='margin:4px 0 8px'>{E(d['description']) or '<span class=muted>no description</span>'}</div>"
                  f"{_alerts(d['name'])}{_disk_rows(rep)}"
                  f"<div class=muted style='font-size:13px'>{tags} report {E(v['last_report'] or 'never')} · {len(d['notes'])} notes</div></div>")
    evs = "".join(f"<tr><td class=muted>{time.strftime('%m-%d %H:%M', time.localtime(e['ts']))}</td><td>{E(e['device'])}</td>"
                  f"<td>{E(e['kind'])}</td><td>{E(e['message'])}</td></tr>" for e in health.events(limit=15))
    hub_base = f"{request.url.scheme}://{request.headers.get('host', 'localhost:8765')}"
    setup_html = (
        f"<details class=card style='margin-top:16px'><summary>Connect Relay &amp; report from other machines</summary>"
        f"<div style='margin-top:10px' class=muted>In Relay, open <b>Settings &rarr; Machines &rarr; Hub</b> and connect to <code>{E(hub_base)}</code> (or click Scan tailnet).</div>"
        f"<div style='margin-top:8px'><b>MCP URL</b>: <code>{E(hub_base)}/mcp</code></div>"
        f"<div style='margin-top:8px'><b>Quick reporter test (macOS / Linux)</b></div>"
        f"<pre>curl -fsSL {E(hub_base)}/report.py | python3 - --hub {E(hub_base)}</pre>"
        f"<div><b>Quick reporter test (Windows PowerShell)</b></div>"
        f"<pre>irm {E(hub_base)}/report.py | python - --hub {E(hub_base)}</pre>"
        f"</details>"
    )
    return page("Devices", f"<h1>Devices</h1><div class=muted>{len(store.list())} machines · {len(health.active_alerts())} active alerts</div>"
                f"{setup_html}<div class=grid>{cards}</div><h2>Recent events</h2><table>{evs or '<tr><td class=muted>none yet</td></tr>'}</table>")


@mcp.custom_route("/d/{name}", methods=["GET"])
async def device_page(request: Request) -> Response:
    try:
        d = store.get(request.path_params["name"])
    except HarnessError:
        return page("Not found", "<h1>Unknown device</h1><a href='/'>back</a>")
    n = E(d["name"])
    rep = health.latest(d["name"]) or {}
    v = server._view(d, tailnet.peers(), full=True)
    notes = "".join(
        f"<tr><td><span class=tag>{E(x['category'])}</span></td><td>{E(x['text'])}<div class=muted style='font-size:12px'>"
        f"{E(x['author'])} · {E(x['updated_at'][:16])}</div></td><td><form method=post action='/d/{n}/note/{E(x['id'])}/delete'>"
        f"<button class=danger>delete</button></form></td></tr>" for x in d["notes"]) or "<tr><td class=muted>no notes yet</td></tr>"
    conts = "".join(f"<tr><td>{E(c['name'])}</td><td class=muted>{E(c['image'] or '')}</td><td>{E(c['status'] or c['state'])}</td></tr>"
                    for c in (rep.get("containers") or {}).get("list", []))
    inv = "".join(f"<details><summary>{E(k)} ({len(val)})</summary><p style='font-size:13px'>{E(', '.join(val))}</p></details>"
                  for k, val in (rep.get("inventory") or {}).items())
    evs = "".join(f"<tr><td class=muted>{time.strftime('%m-%d %H:%M', time.localtime(e['ts']))}</td><td>{E(e['kind'])}</td><td>{E(e['message'])}</td></tr>"
                  for e in health.events(d["name"], 25))
    facts = ""
    if rep:
        up = rep.get("uptime_s") or 0
        facts = (f"<div class=muted>{E(rep.get('os', ''))} · {rep.get('cpus')} CPU · {rep.get('memory', {}).get('total_gb')} GB RAM · "
                 f"up {up // 86400}d {up % 86400 // 3600}h · load {', '.join(map(str, rep.get('load', [])))} · reported {E(server._ago(rep.get('received_at')) or '')}</div>")
    return page(d["name"], f"""
<div><a href='/'>← all devices</a></div><h1>{n}</h1>{facts}<div class=muted><code>{E(v['ssh'])}</code></div>
{_alerts(d['name'])}
<h2>Description</h2>
<form method=post action='/d/{n}/edit' class=card>
<textarea name=description rows=2>{E(d['description'])}</textarea>
<div style='margin-top:8px'>Tags (comma-separated; <code>{ALWAYS_ON_TAG}</code> alerts when silent)</div>
<input type=text name=tags value='{E(", ".join(d["tags"]))}'>
<div style='margin-top:8px'><button>Save</button></div></form>
<h2>Notes</h2><div class=card><table>{notes}</table></div>
<h2>Disks</h2><div class=card>{_disk_rows(rep) or '<span class=muted>no reports</span>'}</div>
<h2>Containers</h2><div class=card><table>{conts or '<tr><td class=muted>none</td></tr>'}</table></div>
<h2>Inventory</h2><div class=card>{inv or '<span class=muted>no full inventory yet</span>'}</div>
<h2>Events</h2><div class=card><table>{evs or '<tr><td class=muted>none</td></tr>'}</table></div>""")


def _same_origin(request: Request) -> bool:
    origin = request.headers.get("origin") or request.headers.get("referer") or ""
    return origin.split("://", 1)[-1].split("/", 1)[0] == request.headers.get("host")


@mcp.custom_route("/d/{name}/edit", methods=["POST"])
async def edit_device(request: Request) -> Response:
    if not _same_origin(request):
        return Response("bad origin", 403)
    form = parse_qs((await request.body()).decode())
    tags = [t.strip() for t in form.get("tags", [""])[0].split(",") if t.strip()]
    store.update(request.path_params["name"], description=form.get("description", [""])[0].strip(), tags=tags)
    return RedirectResponse(f"/d/{request.path_params['name']}", 303)


@mcp.custom_route("/d/{name}/note/{note_id}/delete", methods=["POST"])
async def delete_note(request: Request) -> Response:
    if not _same_origin(request):
        return Response("bad origin", 403)
    store.delete_note(request.path_params["name"], request.path_params["note_id"])
    return RedirectResponse(f"/d/{request.path_params['name']}", 303)


# ---- entry point ---------------------------------------------------------
def _watchdog() -> None:
    while True:
        time.sleep(60)
        try:
            health.check_silent()
        except Exception:  # noqa: BLE001
            log.exception("watchdog failed")


def _self_report_enabled() -> bool:
    raw = os.environ.get("HUB_SELF_REPORT")
    if raw is not None:
        return raw.strip().lower() not in ("0", "false", "no", "off")
    # Default ON for native installs so the hub host reports itself immediately; OFF inside Docker.
    return not Path("/.dockerenv").exists()


def _self_reporter_loop() -> None:
    mod = _load_report_module()
    if mod is None:
        return
    last_full = 0.0
    while True:
        try:
            info = tailnet.self_info()
            if info and info.get("name"):
                now = time.time()
                do_full = (now - last_full) >= 3600
                body = mod.collect(do_full)
                name = _device_for_node(info["name"], body)
                health.ingest(name, body, server.always_on(name))
                if do_full:
                    last_full = now
        except Exception:  # noqa: BLE001
            log.exception("self-report failed")
        time.sleep(300)


def resolve_bind_host(explicit_host: str | None = None) -> str:
    host = (explicit_host or os.environ.get("HUB_HOST") or "").strip()
    if host:
        return host
    detected = tailnet.self_ip()
    if detected:
        return detected
    raise SystemExit("cannot determine Tailscale IP; start Tailscale or set HUB_HOST")


SHUTDOWN_GRACE_SECONDS = 5


def run(host: str | None = None, port: int | None = None) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    bind_host = resolve_bind_host(host)
    bind_port = int(port if port is not None else os.environ.get("HUB_PORT", 8765))
    logins = _allowed_logins()
    info = tailnet.self_info() or {}
    display_host = info.get("name") or bind_host
    log.info(
        "hub on %s:%d (http://%s:%d), allowed logins: %s",
        bind_host,
        bind_port,
        display_host,
        bind_port,
        ", ".join(sorted(logins)),
    )
    # Tailnet access is enforced by TailnetGuard; Host-header checks would break MagicDNS/IP variants.
    app = mcp.streamable_http_app(
        host=bind_host,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    threading.Thread(target=_watchdog, daemon=True).start()
    if _self_report_enabled():
        threading.Thread(target=_self_reporter_loop, daemon=True).start()
    global _active_server, _restart_requested
    _restart_requested = False
    # Agents hold MCP streams open indefinitely, so shutdown must not wait for them: after a
    # self-update that would leave the hub refusing connections and never restarting.
    config = uvicorn.Config(
        TailnetGuard(app, logins),
        host=bind_host,
        port=bind_port,
        log_level="warning",
        timeout_graceful_shutdown=SHUTDOWN_GRACE_SECONDS,
    )
    server_obj = uvicorn.Server(config)
    _active_server = server_obj
    try:
        server_obj.run()
    finally:
        _active_server = None
    if _restart_requested:
        log.info("restarting relay-machines hub after self-update")
        cmd = [sys.executable, "-m", "relay_machines", *sys.argv[1:]]
        if sys.platform != "win32":
            os.execv(sys.executable, cmd)
        subprocess.Popen(cmd, close_fds=True)
        sys.exit(0)
