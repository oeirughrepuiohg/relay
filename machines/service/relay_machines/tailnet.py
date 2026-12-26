"""Helpers around tailscaled (local API socket or CLI) and ssh."""

from __future__ import annotations

import http.client
import json
import os
import shlex
import socket
import subprocess
from typing import Any
from urllib.parse import quote

SOCKET = os.environ.get("TAILSCALE_SOCKET", "/var/run/tailscale/tailscaled.sock")


class _UnixHTTP(http.client.HTTPConnection):
    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(SOCKET)


def _localapi(path: str) -> Any:
    conn = _UnixHTTP("local-tailscaled.sock", timeout=10)
    conn.request("GET", path, headers={"Host": "local-tailscaled.sock"})
    resp = conn.getresponse()
    body = resp.read()
    if resp.status != 200:
        raise OSError(f"tailscale localapi {path}: HTTP {resp.status}")
    return json.loads(body)


def status() -> dict[str, Any]:
    """`tailscale status --json`, via the local API socket when readable, else the CLI. {} if unavailable."""
    try:
        return _localapi("/localapi/v0/status")
    except OSError:
        pass
    try:
        out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, timeout=10, check=True)
        return json.loads(out.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def whois(ip: str) -> dict[str, str] | None:
    """{"name": tailnet hostname, "login": owner login} for the node owning `ip`, or None if not on the tailnet."""
    try:
        info = _localapi(f"/localapi/v0/whois?addr={quote(ip)}:1")
        node = info.get("Node", {})
        name = node.get("ComputedName") or node["Name"].split(".")[0]
        return {"name": name.lower(), "login": (info.get("UserProfile") or {}).get("LoginName", "")}
    except (OSError, KeyError, ValueError):
        return None


def peers() -> dict[str, dict[str, Any]]:
    """Map lowercase hostname -> peer info. Empty if tailscale is unavailable."""
    status_ = status()
    if not status_:
        return {}
    result = {}
    for p in [status_.get("Self", {}), *status_.get("Peer", {}).values()]:
        if not p.get("HostName"):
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
