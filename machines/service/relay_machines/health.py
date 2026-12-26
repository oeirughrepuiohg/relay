"""Reporter ingestion, alert rules, inventory change tracking and the event log."""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

DISK_WARN = int(os.environ.get("DISK_WARN_PCT", 90))
DISK_CRIT = int(os.environ.get("DISK_CRIT_PCT", 97))
SILENT_AFTER = int(os.environ.get("SILENT_AFTER_S", 15 * 60))
ALWAYS_ON_TAG = "always-on"
INVENTORY_KEYS = ("applications", "brew", "brew_casks", "packages_manual", "packages_user", "flatpaks", "services")

Notifier = Callable[[str, str, str], None]  # (title, message, level)


class Health:
    def __init__(self, data_dir: Path, notify: Notifier | None = None):
        self.dir = data_dir
        (self.dir / "reports").mkdir(parents=True, exist_ok=True)
        self.state_path = self.dir / "health-state.json"
        self.events_path = self.dir / "events.jsonl"
        self.notify = notify or (lambda *a: None)
        self.lock = threading.Lock()
        self.state: dict[str, Any] = json.loads(self.state_path.read_text()) if self.state_path.exists() else {}

    # ---- persistence ---------------------------------------------------
    def _save_state(self) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, indent=1))
        os.replace(tmp, self.state_path)

    def _dev_state(self, name: str) -> dict[str, Any]:
        return self.state.setdefault(name, {"alerts": {}, "seen_running": [], "last_report": None})

    def _event(self, device: str, kind: str, message: str, level: str = "info", key: str | None = None) -> dict[str, Any]:
        ev = {"ts": int(time.time()), "device": device, "kind": kind, "level": level, "key": key, "message": message}
        with open(self.events_path, "a") as f:
            f.write(json.dumps(ev) + "\n")
        return ev

    def latest(self, name: str) -> dict[str, Any] | None:
        p = self.dir / "reports" / f"{name}.json"
        return json.loads(p.read_text()) if p.exists() else None

    def events(self, device: str | None = None, limit: int = 50, kinds: tuple[str, ...] | None = None) -> list[dict[str, Any]]:
        if not self.events_path.exists():
            return []
        out = []
        with open(self.events_path) as f:
            for line in f:
                ev = json.loads(line)
                if (device is None or ev["device"] == device) and (kinds is None or ev["kind"] in kinds):
                    out.append(ev)
        return out[-limit:][::-1]

    def active_alerts(self, device: str | None = None) -> list[dict[str, Any]]:
        out = []
        for name, st in self.state.items():
            if device in (None, name):
                out += [{"device": name, "key": k, **a} for k, a in st["alerts"].items()]
        return sorted(out, key=lambda a: (a["level"] != "critical", a["device"]))

    def last_report_at(self, name: str) -> int | None:
        return self.state.get(name, {}).get("last_report")

    # ---- alert bookkeeping --------------------------------------------
    def _set_alerts(self, name: str, current: dict[str, tuple[str, str]]) -> None:
        """Reconcile active alerts with `current` ({key: (level, message)}): notify on new/escalated/resolved."""
        alerts = self._dev_state(name)["alerts"]
        for key, (level, msg) in current.items():
            prev = alerts.get(key)
            if prev is None or (prev["level"] != level and level == "critical"):
                self._event(name, "alert", msg, level, key)
                self.notify(f"{name}: {msg}", msg, level)
                alerts[key] = {"level": level, "message": msg, "since": int(time.time())}
            else:
                prev.update(level=level, message=msg)
        for key in [k for k in alerts if k not in current and not k.startswith("silent")]:
            msg = f"resolved: {alerts[key]['message']}"
            self._event(name, "resolved", msg, "info", key)
            self.notify(f"{name}: {msg}", msg, "resolved")
            del alerts[key]

    # ---- ingestion -----------------------------------------------------
    def ingest(self, name: str, report: dict[str, Any], always_on: bool) -> dict[str, Any]:
        with self.lock:
            st = self._dev_state(name)
            prev = self.latest(name)
            now = int(time.time())
            report["received_at"] = now
            if "inventory" not in report and prev and "inventory" in prev:
                report["inventory"] = prev["inventory"]
                report["inventory_at"] = prev.get("inventory_at")
            elif "inventory" in report:
                report["inventory_at"] = now
                if prev and "inventory" in prev:
                    self._diff_inventory(name, prev["inventory"], report["inventory"])

            # came back after silence
            silent = st["alerts"].pop("silent", None)
            if silent:
                msg = f"reporting again (silent since {time.strftime('%Y-%m-%d %H:%M', time.localtime(silent['since']))})"
                self._event(name, "resolved", msg, "info", "silent")
                self.notify(f"{name}: back online", msg, "resolved")
            elif st["last_report"] is None:
                self._event(name, "seen", "first report from this device")

            self._set_alerts(name, self._rules(st, report))
            st["last_report"] = now
            st["always_on"] = always_on
            path = self.dir / "reports" / f"{name}.json"
            path.write_text(json.dumps(report, indent=1))
            self._save_state()
            return {"ok": True, "device": name, "active_alerts": len(st["alerts"])}

    def _rules(self, st: dict[str, Any], r: dict[str, Any]) -> dict[str, tuple[str, str]]:
        cur: dict[str, tuple[str, str]] = {}
        for d in r.get("disks", []):
            pct, key = d["used_pct"], f"disk:{d['mount']}"
            held = key in st["alerts"] and pct >= DISK_WARN - 2  # hysteresis so it doesn't flap at the threshold
            if pct >= DISK_CRIT:
                cur[key] = ("critical", f"disk {d['mount']} {pct}% full ({d['free_gb']} GB free)")
            elif pct >= DISK_WARN or held:
                cur[key] = ("warning", f"disk {d['mount']} {pct}% full ({d['free_gb']} GB free)")
        for u in r.get("failed_units", []):
            cur[f"unit:{u}"] = ("warning", f"systemd unit failed: {u}")
        containers = (r.get("containers") or {}).get("list", [])
        seen = set(st["seen_running"])
        for c in containers:
            if c["state"] == "running":
                seen.add(c["name"])
            elif c["name"] in seen:
                cur[f"container:{c['name']}"] = ("critical", f"container {c['name']} is {c['state']} ({c['status']})")
        present = {c["name"] for c in containers}
        for gone in seen - present:
            if r.get("containers") is not None:
                cur[f"container:{gone}"] = ("critical", f"container {gone} disappeared")
        st["seen_running"] = sorted(seen)
        for dev, ok in (r.get("smart") or {}).items():
            if ok is False:
                cur[f"smart:{dev}"] = ("critical", f"SMART health check FAILED on {dev}")
        return cur

    def forget_container(self, name: str, container: str) -> None:
        """Stop expecting a container to run (e.g. it was removed on purpose)."""
        with self.lock:
            st = self._dev_state(name)
            st["seen_running"] = [c for c in st["seen_running"] if c != container]
            self._save_state()

    def _diff_inventory(self, name: str, old: dict[str, Any], new: dict[str, Any]) -> None:
        for key in INVENTORY_KEYS:
            if key not in old or key not in new:
                continue
            added, removed = sorted(set(new[key]) - set(old[key])), sorted(set(old[key]) - set(new[key]))
            if added or removed:
                parts = ([f"+{', +'.join(added[:15])}"] if added else []) + ([f"-{', -'.join(removed[:15])}"] if removed else [])
                self._event(name, "change", f"{key}: {' '.join(parts)}", "info", f"inventory:{key}")

    # ---- watchdog ------------------------------------------------------
    def check_silent(self) -> None:
        with self.lock:
            now = int(time.time())
            for name, st in self.state.items():
                last = st.get("last_report")
                if not st.get("always_on") or last is None or "silent" in st["alerts"] or now - last < SILENT_AFTER:
                    continue
                mins = (now - last) // 60
                msg = f"no report for {mins} min; may be down or off the tailnet"
                st["alerts"]["silent"] = {"level": "critical", "message": msg, "since": last}
                self._event(name, "alert", msg, "critical", "silent")
                self.notify(f"{name}: silent", msg, "critical")
            self._save_state()
