#!/usr/bin/env python3
"""relay-machines reporter: collect health + inventory and POST it to the hub.

Standard library only, Python 3.9+, Linux, macOS, and Windows. Run every few
minutes by a systemd timer, launchd agent, or Windows Scheduled Task. The hub
identifies this machine by its Tailscale IP, so no credentials are needed.

    report.py --hub http://HUB_TAILSCALE_IP:8765 [--full] [--print]

--full adds slow inventory (packages/apps, listening ports). Schedule
--full hourly and a light report every 5 minutes.
"""

import argparse
import ctypes
import json
import os
import platform
import shutil
import string
import subprocess
import sys
import time
import urllib.request

VERSION = 1
SKIP_FS = {"tmpfs", "devtmpfs", "overlay", "efivarfs", "squashfs", "devfs", "autofs", "nullfs", "ramfs", "fuse.portal"}
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def sh(cmd, timeout=20):
    """Run a command; return stdout ('' on any failure)."""
    try:
        kwargs = {"capture_output": True, "text": True, "encoding": "utf-8", "errors": "replace", "timeout": timeout}
        if _CREATE_NO_WINDOW:
            kwargs["creationflags"] = _CREATE_NO_WINDOW
        return subprocess.run(cmd, **kwargs).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def _windows_disks():
    out = []
    try:
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        mask = kernel32.GetLogicalDrives()
    except Exception:  # noqa: BLE001
        mask = 0
    for idx, letter in enumerate(string.ascii_uppercase):
        if not (mask & (1 << idx)):
            continue
        root = f"{letter}:\\"
        try:
            # DRIVE_FIXED = 3
            if kernel32.GetDriveTypeW(root) != 3:
                continue
            usage = shutil.disk_usage(root)
        except OSError:
            continue
        if usage.total == 0:
            continue
        out.append({
            "mount": root,
            "device": f"{letter}:",
            "fstype": "ntfs",
            "size_gb": round(usage.total / 2**30, 1),
            "free_gb": round(usage.free / 2**30, 1),
            "used_pct": round(100 * usage.used / usage.total),
        })
    return out


def disks():
    if platform.system() == "Windows":
        return _windows_disks()
    out, seen = [], set()
    darwin = platform.system() == "Darwin"
    cmd = ["df", "-kP"] if darwin else ["df", "-kPT"]
    lines = sh(cmd).splitlines()[1:]
    for line in lines:
        f = line.split()
        if darwin:
            if len(f) < 6 or not f[0].startswith("/dev/"):
                continue
            dev, fstype, size, used, avail, mount = f[0], "apfs", f[1], f[2], f[3], " ".join(f[5:])
            # "/" is the sealed system snapshot; real usage is on the Data volume.
            if mount == "/" or mount.startswith(("/System/Volumes/", "/Library/Developer/", "/Volumes/Recovery")) and mount != "/System/Volumes/Data":
                continue
        else:
            if len(f) < 7 or f[1] in SKIP_FS or mount_is_noise(f[6]) or (f[1].startswith("fuse.") and f[1] != "fuse.mergerfs"):
                continue
            dev, fstype, size, used, avail, mount = f[0], f[1], f[2], f[3], f[4], " ".join(f[6:])
        size, used, avail = int(size), int(used), int(avail)
        if size == 0 or dev in seen:  # skip empty and repeat mounts (btrfs subvolumes, bind mounts)
            continue
        seen.add(dev)
        out.append({
            "mount": mount, "device": dev, "fstype": fstype,
            "size_gb": round(size / 1048576, 1), "free_gb": round(avail / 1048576, 1),
            "used_pct": round(100 * used / (used + avail)) if used + avail else 0,
        })
    return out


def mount_is_noise(m):
    return m.startswith(("/run", "/sys", "/proc", "/dev", "/var/lib/docker", "/snap", "/tmp"))


def _windows_memory():
    class _MemoryStatusEx(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    try:
        stat = _MemoryStatusEx()
        stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
            return {
                "total_gb": round(stat.ullTotalPhys / 2**30, 1),
                "available_gb": round(stat.ullAvailPhys / 2**30, 1),
            }
    except Exception:  # noqa: BLE001
        pass
    return {}


def memory():
    system = platform.system()
    if system == "Windows":
        return _windows_memory()
    if system == "Darwin":
        total = int(sh(["sysctl", "-n", "hw.memsize"]) or 0)
        return {"total_gb": round(total / 2**30, 1)}
    info = {}
    with open("/proc/meminfo", encoding="utf-8") as f:
        for line in f:
            k, v = line.split(":", 1)
            info[k] = int(v.split()[0])
    return {"total_gb": round(info["MemTotal"] / 2**20, 1), "available_gb": round(info.get("MemAvailable", 0) / 2**20, 1)}


def uptime_s():
    system = platform.system()
    if system == "Windows":
        try:
            return int(ctypes.windll.kernel32.GetTickCount64() // 1000)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            return None
    if system == "Darwin":
        raw = sh(["sysctl", "-n", "kern.boottime"])  # { sec = 1733..., usec = ... }
        try:
            return int(time.time() - int(raw.split("sec =")[1].split(",")[0]))
        except (IndexError, ValueError):
            return None
    with open("/proc/uptime", encoding="utf-8") as f:
        return int(float(f.read().split()[0]))


def os_name():
    system = platform.system()
    if system == "Windows":
        ver = platform.version()
        rel = platform.release()
        return f"Windows {rel}" + (f" ({ver})" if ver else "")
    if system == "Darwin":
        return "macOS " + platform.mac_ver()[0]
    try:
        with open("/etc/os-release", encoding="utf-8") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    return line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return platform.platform()


def failed_units():
    if not shutil.which("systemctl"):
        return []
    out = sh(["systemctl", "list-units", "--state=failed", "--no-legend", "--plain", "--no-pager"])
    return sorted({l.split()[0] for l in out.splitlines() if l.strip()})


def containers():
    for tool in ("docker", "podman"):
        if not shutil.which(tool):
            continue
        out = sh([tool, "ps", "-a", "--format", "{{json .}}"])
        if not out.strip():
            continue
        result = []
        for line in out.splitlines():
            try:
                c = json.loads(line)
            except ValueError:
                continue
            names = c.get("Names")
            result.append({
                "name": names[0] if isinstance(names, list) else names,
                "image": c.get("Image"),
                "state": (c.get("State") or "").lower(),
                "status": c.get("Status"),
            })
        return {"runtime": tool, "list": result}
    return None


def smart():
    """Overall SMART health per disk (Linux, needs root + smartctl). None if unavailable."""
    if platform.system() != "Linux" or not hasattr(os, "geteuid") or os.geteuid() != 0 or not shutil.which("smartctl"):
        return None
    scan = sh(["smartctl", "--scan", "-j"])
    try:
        devs = [d["name"] for d in json.loads(scan).get("devices", [])]
    except ValueError:
        return None
    result = {}
    for d in devs:
        try:
            j = json.loads(sh(["smartctl", "-H", "-j", d]))
            result[d] = j.get("smart_status", {}).get("passed")
        except ValueError:
            continue
    return result


def full_inventory():
    inv = {}
    system = platform.system()
    if system == "Windows":
        netstat = sh(["netstat", "-ano", "-p", "TCP"])
        listening = set()
        for line in netstat.splitlines():
            parts = line.split()
            if len(parts) >= 4 and parts[0] == "TCP" and parts[3] == "LISTENING":
                listening.add(parts[1])
        if listening:
            inv["listening"] = sorted(listening)
        return inv
    if system == "Darwin":
        try:
            inv["applications"] = sorted(a[:-4] for a in os.listdir("/Applications") if a.endswith(".app"))
        except OSError:
            pass
        brew = shutil.which("brew") or ("/opt/homebrew/bin/brew" if os.path.exists("/opt/homebrew/bin/brew") else None)
        if brew:
            inv["brew"] = sh([brew, "list", "--formula", "-1"], timeout=60).split()
            inv["brew_casks"] = sh([brew, "list", "--cask", "-1"], timeout=60).split()
        lsof = sh(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"])
        inv["listening"] = sorted({f"{l.split()[0]} {l.split()[8]}" for l in lsof.splitlines()[1:] if len(l.split()) > 8})
    else:
        if shutil.which("dpkg-query"):
            inv["packages_manual"] = sh(["apt-mark", "showmanual"], timeout=60).split()
        elif shutil.which("rpm"):
            inv["packages_user"] = sh(["dnf", "repoquery", "--userinstalled", "--qf", "%{name}\n"], timeout=120).split()
        if shutil.which("flatpak"):
            inv["flatpaks"] = sh(["flatpak", "list", "--app", "--columns=application"]).split()
        if shutil.which("systemctl"):
            out = sh(["systemctl", "list-units", "--type=service", "--state=running", "--no-legend", "--plain", "--no-pager"])
            inv["services"] = sorted(l.split()[0] for l in out.splitlines() if l.strip())
        ss = sh(["ss", "-tlnpH"])
        inv["listening"] = sorted({" ".join(l.split()[3:4] + [l.split()[5].split('"')[1] if '"' in l else ""]).strip() for l in ss.splitlines() if l.strip()})
    return inv


def collect(full):
    load = [round(x, 2) for x in os.getloadavg()] if hasattr(os, "getloadavg") else []
    report = {
        "reporter_version": VERSION,
        "hostname": platform.node().split(".")[0].lower(),
        "os": os_name(),
        "arch": platform.machine(),
        "kernel": platform.release(),
        "cpus": os.cpu_count(),
        "uptime_s": uptime_s(),
        "load": load,
        "memory": memory(),
        "disks": disks(),
        "failed_units": failed_units(),
        "containers": containers(),
        "smart": smart(),
        "collected_at": int(time.time()),
    }
    if full:
        report["inventory"] = full_inventory()
    return report


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--hub", default=os.environ.get("RELAY_MACHINES_HUB"), help="hub URL (or RELAY_MACHINES_HUB)")
    ap.add_argument("--full", action="store_true", help="include slow inventory")
    ap.add_argument("--print", action="store_true", help="print the report instead of sending")
    args = ap.parse_args()
    if not args.hub and not args.print:
        ap.error("--hub (or RELAY_MACHINES_HUB) is required")
    report = collect(args.full)
    if args.print:
        json.dump(report, sys.stdout, indent=2)
        print()
        return
    req = urllib.request.Request(
        args.hub.rstrip("/") + "/report",
        data=json.dumps(report).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            print(resp.read().decode("utf-8").strip())
    except Exception as e:  # noqa: BLE001 - report any failure and exit non-zero for systemd/launchd
        sys.exit(f"relay-machines-report: failed to reach hub {args.hub}: {e}")


if __name__ == "__main__":
    main()
