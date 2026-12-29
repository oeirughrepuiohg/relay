"""Helpers around tailscaled (local API socket or cross-platform CLI) and ssh."""

from __future__ import annotations

import http.client
import json
import os
import shlex
import shutil
import socket
import subprocess
import sys
from typing import Any
from urllib.parse import quote

SOCKET = os.environ.get("TAILSCALE_SOCKET", "/var/run/tailscale/tailscaled.sock")
_CLI_CANDIDATES: tuple[str, ...] = (
    (
        "tailscale",
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    )
    if sys.platform == "win32"
    else (
        "tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/bin/tailscale",
    )
)
_cached_cli: str | None = None
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _tailscale_candidates() -> list[str]:
    env_bin = os.environ.get("TAILSCALE_BIN")
    candidates: list[str] = []
    if env_bin:
        candidates.append(env_bin)
    if _cached_cli:
        candidates.append(_cached_cli)
    for item in _CLI_CANDIDATES:
        if item not in candidates:
            candidates.append(item)
    return candidates


def _run_tailscale(args: list[str], timeout: int = 10) -> str | None:
    global _cached_cli
    for candidate in _tailscale_candidates():
        exe = candidate if os.path.isabs(candidate) else shutil.which(candidate)
        if not exe or not os.path.exists(exe):
            continue
        try:
            kwargs: dict[str, Any] = {
                "capture_output": True,
                "text": True,
                "encoding": "utf-8",
                "timeout": timeout,
                "check": True,
                # Without a terminal, the Mac app's binary opens the app instead of running the command.
                "env": {**os.environ, "TAILSCALE_BE_CLI": "1"},
            }
            if _CREATE_NO_WINDOW:
                kwargs["creationflags"] = _CREATE_NO_WINDOW
            out = subprocess.run([exe, *args], **kwargs)
            _cached_cli = exe
            return out.stdout
        except (OSError, subprocess.SubprocessError):
            if _cached_cli == exe:
                _cached_cli = None
            continue
    return None


class _UnixHTTP(http.client.HTTPConnection):
    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(SOCKET)


def _localapi(path: str) -> Any:
    if not hasattr(socket, "AF_UNIX") or not os.path.exists(SOCKET):
        raise OSError("tailscaled unix socket unavailable")
    conn = _UnixHTTP("local-tailscaled.sock", timeout=10)
    try:
        conn.request("GET", path, headers={"Host": "local-tailscaled.sock"})
        resp = conn.getresponse()
        body = resp.read()
    finally:
        conn.close()
    if resp.status != 200:
        raise OSError(f"tailscale localapi {path}: HTTP {resp.status}")
    return json.loads(body)


def status() -> dict[str, Any]:
    """`tailscale status --json`, via the local API socket when readable, else the CLI. {} if unavailable."""
    try:
        return _localapi("/localapi/v0/status")
    except (OSError, ValueError):
        pass
    raw = _run_tailscale(["status", "--json"])
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        return {}


def _parse_whois_payload(info: dict[str, Any]) -> dict[str, str] | None:
    node = info.get("Node") or {}
    name = node.get("ComputedName") or (node.get("Name") or "").split(".")[0]
    if not name:
        return None
    login = (info.get("UserProfile") or {}).get("LoginName") or ""
    return {"name": str(name).lower(), "login": str(login)}


def _whois_from_status(ip: str) -> dict[str, str] | None:
    st = status()
    if not st:
        return None
    users = st.get("User") or {}
    nodes = [st.get("Self") or {}, *(st.get("Peer") or {}).values()]
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if ip not in (node.get("TailscaleIPs") or []):
            continue
        dns = (node.get("DNSName") or "").rstrip(".")
        name = (dns.split(".")[0] if dns else None) or node.get("HostName") or ""
        if not name:
            return None
        uid = node.get("UserID")
        profile = users.get(str(uid)) if uid is not None else None
        login = (profile or {}).get("LoginName") or ""
        return {"name": str(name).lower(), "login": str(login)}
    return None


def whois(ip: str) -> dict[str, str] | None:
    """{"name": tailnet hostname, "login": owner login} for the node owning `ip`, or None if not on the tailnet."""
    if not ip:
        return None
    addr = f"[{ip}]:1" if ":" in ip else f"{ip}:1"
    try:
        parsed = _parse_whois_payload(_localapi(f"/localapi/v0/whois?addr={quote(addr)}"))
        if parsed:
            return parsed
    except (OSError, KeyError, ValueError):
        pass

    raw = _run_tailscale(["whois", "--json", ip])
    if raw:
        try:
            parsed = _parse_whois_payload(json.loads(raw))
            if parsed:
                return parsed
        except (KeyError, ValueError):
            pass

    return _whois_from_status(ip)


def self_info() -> dict[str, Any] | None:
    """Return Self node details (name, dns_name, ips, ipv4, login) or None if Tailscale is not running."""
    st = status()
    if not st:
        return None
    backend = st.get("BackendState")
    if backend and backend != "Running":
        return None
    me = st.get("Self")
    if not isinstance(me, dict):
        return None
    ips = [ip for ip in (me.get("TailscaleIPs") or []) if isinstance(ip, str) and ip]
    if not ips:
        return None
    ipv4 = next((ip for ip in ips if ":" not in ip), None)
    dns = (me.get("DNSName") or "").rstrip(".")
    name = (dns.split(".")[0] if dns else None) or me.get("HostName") or ""
    uid = me.get("UserID")
    login = ((st.get("User") or {}).get(str(uid)) or {}).get("LoginName") if uid is not None else None
    return {
        "name": str(name).lower(),
        "hostname": me.get("HostName") or name,
        "dns_name": dns or None,
        "ips": ips,
        "ipv4": ipv4,
        "login": str(login).lower() if login else None,
    }


def self_ip() -> str | None:
    """Preferred Tailscale IP (IPv4 first) of this host, or None if unavailable."""
    info = self_info()
    if not info:
        return None
    return info["ipv4"] or info["ips"][0]


def peers() -> dict[str, dict[str, Any]]:
    """Map lowercase hostname -> peer info. Empty if tailscale is unavailable."""
    status_ = status()
    if not status_:
        return {}
    result = {}
    for p in [status_.get("Self", {}), *status_.get("Peer", {}).values()]:
        if not isinstance(p, dict) or not p.get("HostName"):
            continue
        dns = (p.get("DNSName") or "").rstrip(".")
        info = {
            "hostname": p["HostName"],
            "dns_name": dns,
            "ips": p.get("TailscaleIPs", []),
            "os": p.get("OS"),
            "online": bool(p.get("Online")) or p is status_.get("Self"),
            "last_seen": p.get("LastSeen"),
            "is_self": p is status_.get("Self"),
        }
        result[p["HostName"].lower()] = info
        if dns:
            result[dns.split(".")[0].lower()] = info
    return result


def match(dev: dict[str, Any], tail: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    host = dev["host"].lower()
    for key in (dev["name"], host, host.split(".")[0]):
        if key in tail:
            return tail[key]
    for info in tail.values():
        if host in info["ips"]:
            return info
    return None


def ssh_target(dev: dict[str, Any], peer: dict[str, Any] | None = None) -> list[str]:
    """ssh argv. A bare tailnet name always maps to its Tailscale IPv4, so LAN DNS can't hijack it."""
    host = dev["host"]
    if peer and peer["ips"] and "." not in host and ":" not in host:
        host = peer["ips"][0]
    args = ["ssh"]
    if dev.get("ssh_port") and int(dev["ssh_port"]) != 22:
        args += ["-p", str(dev["ssh_port"])]
    args.append(f"{dev['ssh_user']}@{host}" if dev.get("ssh_user") else host)
    return args


PROBE_SCRIPT = r"""
echo "## uname"; uname -a
if [ "$(uname)" = Darwin ]; then
  echo "## os"; sw_vers
  echo "## hardware"; sysctl -n hw.model machdep.cpu.brand_string; echo "$(($(sysctl -n hw.memsize) / 1073741824)) GiB RAM"
  echo "## uptime"; uptime
  echo "## disk"; df -h / /System/Volumes/Data 2>/dev/null
  echo "## applications"; ls /Applications | sed 's/\.app$//' | tr '\n' ',' ; echo
  echo "## homebrew"; (brew list --formula 2>/dev/null || /opt/homebrew/bin/brew list --formula 2>/dev/null) | tr '\n' ' '; echo
  echo "## containers"; docker ps --format '{{.Names}} {{.Image}} {{.Status}}' 2>/dev/null
  echo "## listening ports"; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $1, $9}' | sort -u | head -40
else
  echo "## os"; grep -E '^(PRETTY_NAME|ID|VERSION_ID)=' /etc/os-release
  echo "## uptime"; uptime
  echo "## cpu/mem"; nproc; free -h | head -2
  echo "## disk"; df -h -x tmpfs -x devtmpfs -x overlay -x efivarfs 2>/dev/null | head -15
  echo "## running services"; systemctl list-units --type=service --state=running --no-legend --no-pager 2>/dev/null | awk '{print $1}' | head -60
  echo "## containers"; (docker ps --format '{{.Names}} {{.Image}} {{.Status}}' 2>/dev/null || podman ps --format '{{.Names}} {{.Image}} {{.Status}}' 2>/dev/null)
  echo "## listening ports"; ss -tlnpH 2>/dev/null | head -40
fi
"""


def probe(dev: dict[str, Any], timeout: int = 30) -> str:
    """Run a fixed, read-only inventory script on the device over ssh (non-interactive)."""
    cmd = ssh_target(dev, match(dev, peers()))
    cmd[1:1] = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
    cmd += ["sh", "-c", shlex.quote(PROBE_SCRIPT)]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return f"probe timed out after {timeout}s"
    text = out.stdout
    if out.returncode != 0 and not text.strip():
        return f"ssh failed (exit {out.returncode}): {out.stderr.strip()}"
    return text[:20000]
