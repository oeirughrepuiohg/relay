"""File-backed theme sync store with file locking, atomic writes, and global/per-device toggles."""

from __future__ import annotations

import fcntl
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MAX_THEME_SYNC_BYTES = 2_500_000
MAX_CUSTOM_THEMES = 64
MAX_THEME_ID_LEN = 64
MAX_DEVICE_NAME_LEN = 128
VALID_APPEARANCE_MODES = ("system", "light", "dark")
VALID_APPEARANCES = ("light", "dark")


class ThemeSyncValidationError(ValueError):
    """Raised when an incoming theme sync payload fails validation."""


class ThemeSyncConflictError(Exception):
    """Raised when expectedRevision does not match or syncing is disabled for the caller."""

    def __init__(self, current: dict[str, Any]):
        super().__init__("theme sync conflict")
        self.current = current


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _empty_record() -> dict[str, Any]:
    return {
        "version": 1,
        "enabled": False,
        "devices": {},
        "config_revision": 0,
        "revision": 0,
        "updated_at": None,
        "updated_by": None,
        "state": None,
    }


def _norm_device(name: Any) -> str:
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_DEVICE_NAME_LEN:
        raise ThemeSyncValidationError("device name must be a non-empty string")
    return name.strip().lower()


def validate_theme_state(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ThemeSyncValidationError("state must be a JSON object")

    theme = raw.get("theme")
    if not isinstance(theme, str) or not theme or len(theme) > MAX_THEME_ID_LEN:
        raise ThemeSyncValidationError("theme must be a non-empty string")

    appearance_mode = raw.get("appearanceMode")
    if appearance_mode not in VALID_APPEARANCE_MODES:
        raise ThemeSyncValidationError("appearanceMode must be system, light, or dark")

    raw_halves = raw.get("themeHalves")
    halves: dict[str, str] | None = None
    if raw_halves is not None:
        if not isinstance(raw_halves, dict):
            raise ThemeSyncValidationError("themeHalves must be an object or null")
        cleaned_halves: dict[str, str] = {}
        for key in VALID_APPEARANCES:
            val = raw_halves.get(key)
            if val is None:
                continue
            if not isinstance(val, str) or not val or len(val) > MAX_THEME_ID_LEN:
                raise ThemeSyncValidationError(f"themeHalves.{key} must be a non-empty string")
            cleaned_halves[key] = val
        halves = cleaned_halves or None

    raw_custom = raw.get("customThemes")
    if not isinstance(raw_custom, list) or len(raw_custom) > MAX_CUSTOM_THEMES:
        raise ThemeSyncValidationError(f"customThemes must be a list of at most {MAX_CUSTOM_THEMES} themes")

    custom_themes: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in raw_custom:
        if not isinstance(item, dict):
            raise ThemeSyncValidationError("each custom theme must be an object")
        tid = item.get("id")
        label = item.get("label")
        appearance = item.get("appearance")
        colors = item.get("colors")
        if not isinstance(tid, str) or not tid or len(tid) > MAX_THEME_ID_LEN:
            raise ThemeSyncValidationError("custom theme id must be a non-empty string")
        if tid in seen_ids:
            continue
        if not isinstance(label, str) or not label.strip() or len(label.strip()) > 64:
            raise ThemeSyncValidationError(f"custom theme {tid!r} must have a valid label")
        if appearance not in VALID_APPEARANCES:
            raise ThemeSyncValidationError(f"custom theme {tid!r} must have appearance light or dark")
        if not isinstance(colors, dict):
            raise ThemeSyncValidationError(f"custom theme {tid!r} must have a colors object")
        seen_ids.add(tid)
        custom_themes.append(item)

    return {
        "theme": theme,
        "appearanceMode": appearance_mode,
        "themeHalves": halves,
        "customThemes": custom_themes,
    }


def validate_config_patch(raw: Any) -> tuple[bool | None, dict[str, bool] | None]:
    if not isinstance(raw, dict):
        raise ThemeSyncValidationError("config must be a JSON object")
    enabled: bool | None = None
    if "enabled" in raw:
        if not isinstance(raw["enabled"], bool):
            raise ThemeSyncValidationError("config.enabled must be a boolean")
        enabled = raw["enabled"]
    devices: dict[str, bool] | None = None
    if "devices" in raw:
        raw_devices = raw["devices"]
        if not isinstance(raw_devices, dict):
            raise ThemeSyncValidationError("config.devices must be an object")
        devices = {}
        for name, flag in raw_devices.items():
            if not isinstance(flag, bool):
                raise ThemeSyncValidationError(f"config.devices[{name!r}] must be a boolean")
            devices[_norm_device(name)] = flag
    if enabled is None and not devices:
        raise ThemeSyncValidationError("config must specify enabled or devices")
    return enabled, devices


class ThemeSyncStore:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "theme-sync.json"
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def _read(self) -> dict[str, Any]:
        if not self.path.exists():
            return _empty_record()
        data = json.loads(self.path.read_text())
        if not isinstance(data, dict) or not isinstance(data.get("revision"), int):
            return _empty_record()
        record = _empty_record()
        record.update(data)
        if not isinstance(record["enabled"], bool):
            record["enabled"] = False
        if not isinstance(record["devices"], dict):
            record["devices"] = {}
        else:
            record["devices"] = {
                str(k).strip().lower(): bool(v)
                for k, v in record["devices"].items()
                if isinstance(k, str) and k.strip() and isinstance(v, bool)
            }
        if not isinstance(record["config_revision"], int):
            record["config_revision"] = 0
        return record

    def _write(self, data: dict[str, Any]) -> None:
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".theme-sync-")
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.replace(tmp, self.path)

    def get(self) -> dict[str, Any]:
        lock_path = self.path.with_suffix(".lock")
        with open(lock_path, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            return self._read()

    def update_config(self, raw_config: Any) -> dict[str, Any]:
        enabled, devices = validate_config_patch(raw_config)
        lock_path = self.path.with_suffix(".lock")
        with open(lock_path, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            data = self._read()
            changed = False
            if enabled is not None and data["enabled"] != enabled:
                data["enabled"] = enabled
                changed = True
            if devices:
                for name, flag in devices.items():
                    if data["devices"].get(name) != flag:
                        data["devices"][name] = flag
                        changed = True
            if changed:
                data["version"] = 1
                data["config_revision"] = int(data.get("config_revision") or 0) + 1
                self._write(data)
            return dict(data)

    def put(
        self,
        raw_state: Any,
        updated_by: str,
        expected_revision: int | None = None,
    ) -> dict[str, Any]:
        state = validate_theme_state(raw_state)
        caller = _norm_device(updated_by)
        if expected_revision is not None and (
            not isinstance(expected_revision, int) or isinstance(expected_revision, bool) or expected_revision < 0
        ):
            raise ThemeSyncValidationError("expectedRevision must be a non-negative integer")
        lock_path = self.path.with_suffix(".lock")
        with open(lock_path, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            data = self._read()
            if not data["enabled"] or data["devices"].get(caller, True) is False:
                raise ThemeSyncConflictError(dict(data))
            current_rev = int(data.get("revision") or 0)
            if expected_revision is not None and current_rev != expected_revision:
                raise ThemeSyncConflictError(dict(data))
            if data.get("state") == state and current_rev > 0:
                return dict(data)
            data["version"] = 1
            data["revision"] = current_rev + 1
            data["updated_at"] = _now()
            data["updated_by"] = caller
            data["state"] = state
            self._write(data)
            return dict(data)
