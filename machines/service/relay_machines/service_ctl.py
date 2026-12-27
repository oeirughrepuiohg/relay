"""Cross-platform native background service installer for the hub and reporter.

Supports:
  - macOS: launchd LaunchAgents (~/Library/LaunchAgents)
  - Linux: systemd user services/timers (~/.config/systemd/user)
  - Windows: Scheduled Tasks (ONLOGON / MINUTE / HOURLY, no admin needed)
"""

from __future__ import annotations

import json
import os
import plistlib
import shlex
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

from . import tailnet

MAC_HUB_LABEL = "io.github.oeirughrepuiohg.relay.hub"
MAC_REPORTER_LABEL = "io.github.oeirughrepuiohg.relay.reporter"
MAC_REPORTER_FULL_LABEL = "io.github.oeirughrepuiohg.relay.reporter-full"

LINUX_HUB_UNIT = "relay-machines-hub.service"
LINUX_REPORTER_UNIT = "relay-machines-reporter"
LINUX_REPORTER_FULL_UNIT = "relay-machines-reporter-full"

WIN_HUB_TASK = "RelayMachinesHub"
WIN_REPORTER_TASK = "RelayMachinesReporter"
WIN_REPORTER_FULL_TASK = "RelayMachinesReporterFull"

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_DETACHED_PROCESS = getattr(subprocess, "DETACHED_PROCESS", 0)
_CREATE_NEW_PROCESS_GROUP = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)

REPO_INSTALL_SPEC = "git+https://github.com/oeirughrepuiohg/relay.git#subdirectory=machines/service"


def _default_data_dir() -> Path:
    if env := os.environ.get("RELAY_MACHINES_DATA_DIR"):
        return Path(env).expanduser()
    if env := os.environ.get("RELAY_MACHINES_DB"):
        return Path(env).expanduser().parent
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "relay-machines"
    if xdg := os.environ.get("XDG_DATA_HOME"):
        return Path(xdg).expanduser() / "relay-machines"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "relay-machines"
    return Path.home() / ".local" / "share" / "relay-machines"


def _run(cmd: list[str], check: bool = False, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": timeout,
    }
    if _CREATE_NO_WINDOW:
        kwargs["creationflags"] = _CREATE_NO_WINDOW
    proc = subprocess.run(cmd, **kwargs)
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise RuntimeError(f"{' '.join(cmd)}: {detail}")
    return proc


def _is_ephemeral_python(exe: str) -> bool:
    low = exe.replace("\\", "/").lower()
    return "/uv/archive-v" in low or "/cache/uv/" in low or "/tmp/" in low or "/temp/" in low


def _venv_python(venv_dir: Path) -> Path:
    return venv_dir / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def ensure_persistent_python(data_dir: Path) -> Path:
    """Return a durable Python interpreter path for service files (bootstrapping a venv if run from uvx)."""
    current = Path(sys.executable).resolve()
    if not _is_ephemeral_python(str(current)):
        return current
    venv_dir = data_dir / "venv"
    py = _venv_python(venv_dir)
    pkg_root = Path(__file__).resolve().parent.parent
    source = str(pkg_root) if (pkg_root / "pyproject.toml").is_file() else REPO_INSTALL_SPEC
    uv = shutil.which("uv")
    if uv:
        if not py.exists():
            _run([uv, "venv", str(venv_dir)], check=True, timeout=120)
        _run([uv, "pip", "install", "--python", str(py), "--upgrade", source], check=True, timeout=300)
        return py
    if not py.exists():
        _run([sys.executable, "-m", "venv", str(venv_dir)], check=True, timeout=120)
    _run([str(py), "-m", "pip", "install", "--upgrade", source], check=True, timeout=300)
    return py


def _meta_path(data_dir: Path) -> Path:
    return data_dir / "service.json"


def _read_meta(data_dir: Path) -> dict[str, Any]:
    p = _meta_path(data_dir)
    if not p.is_file():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_meta(data_dir: Path, meta: dict[str, Any]) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    _meta_path(data_dir).write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")


# ---- platform paths & generators ----------------------------------------
def _mac_agent_path(label: str) -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{label}.plist"


def _linux_unit_dir() -> Path:
    base = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")).expanduser()
    return base / "systemd" / "user"


def _win_hub_launcher(data_dir: Path) -> Path:
    return data_dir / "run-hub.cmd"


def _win_pythonw(python_exe: Path) -> Path:
    pw = python_exe.with_name("pythonw.exe")
    return pw if pw.is_file() else python_exe


def render_mac_hub_plist(
    python_exe: Path,
    data_dir: Path,
    port: int,
    host: str | None = None,
    ntfy_url: str | None = None,
) -> dict[str, Any]:
    log_dir = data_dir / "logs"
    env = {
        "HUB_PORT": str(port),
        "RELAY_MACHINES_DATA_DIR": str(data_dir),
        "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Applications/Tailscale.app/Contents/MacOS",
    }
    if host:
        env["HUB_HOST"] = host
    if ntfy_url:
        env["NTFY_URL"] = ntfy_url
    return {
        "Label": MAC_HUB_LABEL,
        "ProgramArguments": [str(python_exe), "-m", "relay_machines", "serve"],
        "EnvironmentVariables": env,
        "RunAtLoad": True,
        "KeepAlive": True,
        "StandardOutPath": str(log_dir / "hub.log"),
        "StandardErrorPath": str(log_dir / "hub.log"),
    }


def render_linux_hub_unit(
    python_exe: Path,
    data_dir: Path,
    port: int,
    host: str | None = None,
    ntfy_url: str | None = None,
) -> str:
    env_lines = [
        f'Environment="HUB_PORT={port}"',
        f'Environment="RELAY_MACHINES_DATA_DIR={data_dir}"',
    ]
    if host:
        env_lines.append(f'Environment="HUB_HOST={host}"')
    if ntfy_url:
        env_lines.append(f'Environment="NTFY_URL={ntfy_url}"')
    exec_start = f"{shlex.quote(str(python_exe))} -m relay_machines serve"
    return (
        "[Unit]\n"
        "Description=Relay Machines Hub\n"
        "After=network-online.target\n\n"
        "[Service]\n"
        "Type=simple\n"
        f"ExecStart={exec_start}\n"
        + "\n".join(env_lines)
        + "\nRestart=on-failure\n"
        "RestartSec=5\n\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )


def render_windows_hub_launcher(
    python_exe: Path,
    data_dir: Path,
    port: int,
    host: str | None = None,
    ntfy_url: str | None = None,
) -> str:
    lines = [
        "@echo off",
        "setlocal",
        f'set "HUB_PORT={port}"',
        f'set "RELAY_MACHINES_DATA_DIR={data_dir}"',
    ]
    if host:
        lines.append(f'set "HUB_HOST={host}"')
    if ntfy_url:
        lines.append(f'set "NTFY_URL={ntfy_url}"')
    exe = _win_pythonw(python_exe)
    lines.append(f'"{exe}" -m relay_machines serve')
    return "\r\n".join(lines) + "\r\n"


def _probe_local_health(host: str, port: int, timeout: float = 2.0) -> dict[str, Any] | None:
    for candidate in (host, "127.0.0.1"):
        if not candidate:
            continue
        url_host = f"[{candidate}]" if ":" in candidate else candidate
        try:
            with urllib.request.urlopen(f"http://{url_host}:{port}/health", timeout=timeout) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8"))
                    if isinstance(data, dict) and data.get("ok"):
                        return data
        except Exception:  # noqa: BLE001
            continue
    return None


def wait_until_healthy(host: str, port: int, timeout: float = 15.0) -> dict[str, Any] | None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        info = _probe_local_health(host, port, timeout=1.5)
        if info:
            return info
        time.sleep(0.4)
    return None


# ---- hub service operations ---------------------------------------------
def hub_service_file(data_dir: Path | None = None) -> Path:
    dd = data_dir or _default_data_dir()
    if sys.platform == "darwin":
        return _mac_agent_path(MAC_HUB_LABEL)
    if sys.platform == "win32":
        return _win_hub_launcher(dd)
    return _linux_unit_dir() / LINUX_HUB_UNIT


def hub_status(data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    meta = _read_meta(dd)
    port = int(meta.get("port") or os.environ.get("HUB_PORT") or 8765)
    ts_info = tailnet.self_info()
    ts_ip = (ts_info or {}).get("ipv4") or ((ts_info or {}).get("ips") or [None])[0]
    host = meta.get("host") or ts_ip
    display_host = (ts_info or {}).get("dns_name") or (ts_info or {}).get("name") or host
    service_file = hub_service_file(dd)
    installed = service_file.is_file()
    health_info = _probe_local_health(host or "", port) if (host or installed) else None
    running = health_info is not None

    if not running and installed:
        if sys.platform == "darwin":
            proc = _run(["launchctl", "print", f"gui/{os.getuid()}/{MAC_HUB_LABEL}"])
            running = proc.returncode == 0 and "state = running" in proc.stdout
        elif sys.platform != "win32" and shutil.which("systemctl"):
            proc = _run(["systemctl", "--user", "is-active", LINUX_HUB_UNIT])
            running = proc.stdout.strip() == "active"

    url = f"http://{display_host}:{port}" if display_host else None
    reporter_installed = _is_reporter_installed(dd)
    return {
        "platform": sys.platform,
        "installed": installed,
        "running": running,
        "healthy": health_info is not None,
        "host": host,
        "port": port,
        "url": url,
        "machines_url": f"{url}/machines" if url else None,
        "mcp_url": f"{url}/mcp" if url else None,
        "data_dir": str(dd),
        "log_path": str(dd / "logs" / "hub.log"),
        "service_file": str(service_file),
        "tailscale": {
            "available": ts_info is not None,
            "ip": ts_ip,
            "name": (ts_info or {}).get("name"),
            "dns_name": (ts_info or {}).get("dns_name"),
            "login": (ts_info or {}).get("login"),
        },
        "reporter_installed": reporter_installed,
    }


def install_hub(
    *,
    port: int = 8765,
    host: str | None = None,
    data_dir: Path | None = None,
    ntfy_url: str | None = None,
) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    dd.mkdir(parents=True, exist_ok=True)
    (dd / "logs").mkdir(parents=True, exist_ok=True)

    ts_info = tailnet.self_info()
    bind_host = (host or "").strip() or (ts_info or {}).get("ipv4") or ((ts_info or {}).get("ips") or [None])[0]
    if not bind_host:
        raise RuntimeError("Tailscale is not running on this machine. Start Tailscale first or pass --host.")

    python_exe = ensure_persistent_python(dd)
    _write_meta(dd, {
        "host": host or None,
        "port": port,
        "ntfy_url": ntfy_url or None,
        "python": str(python_exe),
    })

    if sys.platform == "darwin":
        plist_path = _mac_agent_path(MAC_HUB_LABEL)
        plist_path.parent.mkdir(parents=True, exist_ok=True)
        plist_data = render_mac_hub_plist(python_exe, dd, port, host=host, ntfy_url=ntfy_url)
        with open(plist_path, "wb") as f:
            plistlib.dump(plist_data, f)
        uid = os.getuid()
        _run(["launchctl", "bootout", f"gui/{uid}/{MAC_HUB_LABEL}"])
        proc = _run(["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)])
        if proc.returncode != 0:
            _run(["launchctl", "load", "-w", str(plist_path)], check=True)
    elif sys.platform == "win32":
        launcher = _win_hub_launcher(dd)
        launcher.write_text(
            render_windows_hub_launcher(python_exe, dd, port, host=host, ntfy_url=ntfy_url),
            encoding="utf-8",
        )
        _run(["schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", WIN_HUB_TASK, "/TR", f'"{launcher}"'], check=True)
        stop_hub(dd)
        env = dict(os.environ)
        env["HUB_PORT"] = str(port)
        env["RELAY_MACHINES_DATA_DIR"] = str(dd)
        if host:
            env["HUB_HOST"] = host
        if ntfy_url:
            env["NTFY_URL"] = ntfy_url
        log_file = open(dd / "logs" / "hub.log", "a", encoding="utf-8")
        proc = subprocess.Popen(
            [str(_win_pythonw(python_exe)), "-m", "relay_machines", "serve"],
            env=env,
            stdout=log_file,
            stderr=log_file,
            creationflags=_CREATE_NO_WINDOW | _DETACHED_PROCESS | _CREATE_NEW_PROCESS_GROUP,
            close_fds=True,
        )
        (dd / "hub.pid").write_text(str(proc.pid), encoding="utf-8")
    else:
        if not shutil.which("systemctl"):
            raise RuntimeError("systemd user services (systemctl) are not available on this host; run `relay-machines serve` or Docker Compose instead.")
        unit_dir = _linux_unit_dir()
        unit_dir.mkdir(parents=True, exist_ok=True)
        unit_path = unit_dir / LINUX_HUB_UNIT
        unit_path.write_text(
            render_linux_hub_unit(python_exe, dd, port, host=host, ntfy_url=ntfy_url),
            encoding="utf-8",
        )
        _run(["systemctl", "--user", "daemon-reload"], check=True)
        _run(["systemctl", "--user", "enable", "--now", LINUX_HUB_UNIT], check=True)
        _run(["systemctl", "--user", "restart", LINUX_HUB_UNIT], check=True)

    wait_until_healthy(bind_host, port, timeout=15.0)
    return hub_status(dd)


def start_hub(data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    meta = _read_meta(dd)
    port = int(meta.get("port") or 8765)
    bind_host = meta.get("host") or tailnet.self_ip() or ""
    if sys.platform == "darwin":
        plist_path = _mac_agent_path(MAC_HUB_LABEL)
        if not plist_path.is_file():
            raise RuntimeError("Hub service is not installed on this machine.")
        uid = os.getuid()
        proc = _run(["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)])
        if proc.returncode != 0:
            _run(["launchctl", "kickstart", "-k", f"gui/{uid}/{MAC_HUB_LABEL}"])
    elif sys.platform == "win32":
        launcher = _win_hub_launcher(dd)
        if not launcher.is_file():
            raise RuntimeError("Hub service is not installed on this machine.")
        py = Path(meta.get("python") or sys.executable)
        env = dict(os.environ)
        env["HUB_PORT"] = str(port)
        env["RELAY_MACHINES_DATA_DIR"] = str(dd)
        if meta.get("host"):
            env["HUB_HOST"] = str(meta["host"])
        if meta.get("ntfy_url"):
            env["NTFY_URL"] = str(meta["ntfy_url"])
        (dd / "logs").mkdir(parents=True, exist_ok=True)
        log_file = open(dd / "logs" / "hub.log", "a", encoding="utf-8")
        proc = subprocess.Popen(
            [str(_win_pythonw(py)), "-m", "relay_machines", "serve"],
            env=env,
            stdout=log_file,
            stderr=log_file,
            creationflags=_CREATE_NO_WINDOW | _DETACHED_PROCESS | _CREATE_NEW_PROCESS_GROUP,
            close_fds=True,
        )
        (dd / "hub.pid").write_text(str(proc.pid), encoding="utf-8")
    else:
        _run(["systemctl", "--user", "start", LINUX_HUB_UNIT], check=True)
    if bind_host:
        wait_until_healthy(bind_host, port, timeout=12.0)
    return hub_status(dd)


def stop_hub(data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    if sys.platform == "darwin":
        uid = os.getuid()
        _run(["launchctl", "bootout", f"gui/{uid}/{MAC_HUB_LABEL}"])
    elif sys.platform == "win32":
        pid_file = dd / "hub.pid"
        if pid_file.is_file():
            pid = pid_file.read_text(encoding="utf-8").strip()
            if pid.isdigit():
                _run(["taskkill", "/PID", pid, "/F", "/T"])
            pid_file.unlink(missing_ok=True)
        _run(["schtasks", "/End", "/TN", WIN_HUB_TASK])
    else:
        if shutil.which("systemctl"):
            _run(["systemctl", "--user", "stop", LINUX_HUB_UNIT])
    return hub_status(dd)


def uninstall_hub(data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    stop_hub(dd)
    if sys.platform == "darwin":
        _mac_agent_path(MAC_HUB_LABEL).unlink(missing_ok=True)
    elif sys.platform == "win32":
        _run(["schtasks", "/Delete", "/F", "/TN", WIN_HUB_TASK])
        _win_hub_launcher(dd).unlink(missing_ok=True)
    else:
        if shutil.which("systemctl"):
            _run(["systemctl", "--user", "disable", "--now", LINUX_HUB_UNIT])
            (_linux_unit_dir() / LINUX_HUB_UNIT).unlink(missing_ok=True)
            _run(["systemctl", "--user", "daemon-reload"])
    _meta_path(dd).unlink(missing_ok=True)
    return hub_status(dd)


# ---- reporter service operations ----------------------------------------
def _is_reporter_installed(data_dir: Path) -> bool:
    if sys.platform == "darwin":
        return _mac_agent_path(MAC_REPORTER_LABEL).is_file()
    if sys.platform == "win32":
        return (data_dir / "report.py").is_file() and _run(["schtasks", "/Query", "/TN", WIN_REPORTER_TASK]).returncode == 0
    return (_linux_unit_dir() / f"{LINUX_REPORTER_UNIT}.timer").is_file()


def _copy_or_download_report(hub_url: str, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    local = Path(__file__).resolve().parent.parent / "report.py"
    if local.is_file():
        shutil.copyfile(local, dest)
        return dest
    base = hub_url.rstrip("/")
    if base.endswith("/machines"):
        base = base[: -len("/machines")]
    with urllib.request.urlopen(f"{base}/report.py", timeout=15) as resp:
        dest.write_bytes(resp.read())
    return dest


def _normalize_hub_base(hub_url: str) -> str:
    url = hub_url.strip().rstrip("/")
    if "://" not in url:
        url = f"http://{url}"
    if url.endswith("/machines"):
        url = url[: -len("/machines")]
    return url


def install_reporter(hub_url: str, data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    dd.mkdir(parents=True, exist_ok=True)
    (dd / "logs").mkdir(parents=True, exist_ok=True)
    base = _normalize_hub_base(hub_url)
    script = _copy_or_download_report(base, dd / "report.py")
    py = ensure_persistent_python(dd)

    if sys.platform == "darwin":
        for label, interval, extra in (
            (MAC_REPORTER_LABEL, 300, []),
            (MAC_REPORTER_FULL_LABEL, 3600, ["--full"]),
        ):
            plist_path = _mac_agent_path(label)
            plist_path.parent.mkdir(parents=True, exist_ok=True)
            plist_data = {
                "Label": label,
                "ProgramArguments": [str(py), str(script), "--hub", base, *extra],
                "StartInterval": interval,
                "RunAtLoad": True,
                "StandardOutPath": str(dd / "logs" / "reporter.log"),
                "StandardErrorPath": str(dd / "logs" / "reporter.log"),
            }
            with open(plist_path, "wb") as f:
                plistlib.dump(plist_data, f)
            uid = os.getuid()
            _run(["launchctl", "bootout", f"gui/{uid}/{label}"])
            proc = _run(["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)])
            if proc.returncode != 0:
                _run(["launchctl", "load", "-w", str(plist_path)], check=True)
    elif sys.platform == "win32":
        exe = _win_pythonw(py)
        _run([
            "schtasks", "/Create", "/F", "/SC", "MINUTE", "/MO", "5",
            "/TN", WIN_REPORTER_TASK,
            "/TR", f'"{exe}" "{script}" --hub {base}',
        ], check=True)
        _run([
            "schtasks", "/Create", "/F", "/SC", "HOURLY", "/MO", "1",
            "/TN", WIN_REPORTER_FULL_TASK,
            "/TR", f'"{exe}" "{script}" --hub {base} --full',
        ], check=True)
    else:
        if not shutil.which("systemctl"):
            raise RuntimeError("systemctl --user is not available; schedule report.py with cron instead.")
        unit_dir = _linux_unit_dir()
        unit_dir.mkdir(parents=True, exist_ok=True)
        for unit, period, extra in (
            (LINUX_REPORTER_UNIT, "5min", ""),
            (LINUX_REPORTER_FULL_UNIT, "1h", " --full"),
        ):
            (unit_dir / f"{unit}.service").write_text(
                f"[Unit]\nDescription=Relay Machines Reporter ({period})\n\n"
                f"[Service]\nType=oneshot\nExecStart={shlex.quote(str(py))} {shlex.quote(str(script))} --hub {shlex.quote(base)}{extra}\n",
                encoding="utf-8",
            )
            (unit_dir / f"{unit}.timer").write_text(
                f"[Unit]\nDescription=Relay Machines Reporter Timer ({period})\n\n"
                f"[Timer]\nOnBootSec=1min\nOnUnitActiveSec={period}\nPersistent=true\n\n"
                f"[Install]\nWantedBy=timers.target\n",
                encoding="utf-8",
            )
        _run(["systemctl", "--user", "daemon-reload"], check=True)
        _run(["systemctl", "--user", "enable", "--now", f"{LINUX_REPORTER_UNIT}.timer", f"{LINUX_REPORTER_FULL_UNIT}.timer"], check=True)

    # Send an immediate report so the machine appears right away.
    first = _run([str(py), str(script), "--hub", base], timeout=30)
    return {
        "ok": first.returncode == 0,
        "hub": base,
        "reporter_installed": True,
        "script": str(script),
        "first_report": (first.stdout or first.stderr).strip(),
    }


def uninstall_reporter(data_dir: Path | None = None) -> dict[str, Any]:
    dd = (data_dir or _default_data_dir()).expanduser()
    if sys.platform == "darwin":
        uid = os.getuid()
        for label in (MAC_REPORTER_LABEL, MAC_REPORTER_FULL_LABEL):
            _run(["launchctl", "bootout", f"gui/{uid}/{label}"])
            _mac_agent_path(label).unlink(missing_ok=True)
    elif sys.platform == "win32":
        for task in (WIN_REPORTER_TASK, WIN_REPORTER_FULL_TASK):
            _run(["schtasks", "/Delete", "/F", "/TN", task])
    else:
        if shutil.which("systemctl"):
            for unit in (LINUX_REPORTER_UNIT, LINUX_REPORTER_FULL_UNIT):
                _run(["systemctl", "--user", "disable", "--now", f"{unit}.timer"])
                (_linux_unit_dir() / f"{unit}.timer").unlink(missing_ok=True)
                (_linux_unit_dir() / f"{unit}.service").unlink(missing_ok=True)
            _run(["systemctl", "--user", "daemon-reload"])
    return {"ok": True, "reporter_installed": False}
