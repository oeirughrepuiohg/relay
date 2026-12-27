"""JSON-backed device registry with file locking and atomic writes."""

from __future__ import annotations

import json
import os
import secrets
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from mcp.server.mcpserver.exceptions import ToolError

from ._lock import file_lock


class HarnessError(ToolError):
    """User-facing error; its message is shown to the agent."""

NOTE_CATEGORIES = ("software", "purpose", "config", "hardware", "issue", "other")
DEVICE_FIELDS = ("host", "ssh_user", "ssh_port", "description", "tags", "os")


def default_data_dir() -> Path:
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


def default_db_path() -> Path:
    if env := os.environ.get("RELAY_MACHINES_DB"):
        return Path(env).expanduser()
    return default_data_dir() / "devices.json"


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def norm(name: str) -> str:
    key = name.strip().lower()
    if not key:
        raise HarnessError("device name must not be empty")
    return key


class Store:
    def __init__(self, path: Path | None = None):
        self.path = path or default_db_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def _locked(self, write: bool) -> Iterator[dict[str, Any]]:
        lock_path = self.path.with_suffix(".lock")
        with file_lock(lock_path, exclusive=write):
            data = self._read()
            yield data
            if write:
                self._write(data)

    def _read(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"version": 1, "devices": {}}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _write(self, data: dict[str, Any]) -> None:
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".devices-")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.replace(tmp, self.path)

    @staticmethod
    def _get(data: dict[str, Any], name: str) -> dict[str, Any]:
        dev = data["devices"].get(norm(name))
        if dev is None:
            known = ", ".join(sorted(data["devices"])) or "(none)"
            raise HarnessError(f"unknown device {name!r}; known devices: {known}")
        return dev

    # ---- devices -------------------------------------------------------
    def list(self) -> list[dict[str, Any]]:
        with self._locked(False) as data:
            return [data["devices"][k] for k in sorted(data["devices"])]

    def get(self, name: str) -> dict[str, Any]:
        with self._locked(False) as data:
            return self._get(data, name)

    def add(self, name: str, host: str | None = None, **fields: Any) -> dict[str, Any]:
        key = norm(name)
        with self._locked(True) as data:
            if key in data["devices"]:
                raise HarnessError(f"device {name!r} already exists; use update_device")
            dev = {
                "id": secrets.token_hex(16),
                "name": key,
                "host": host or key,
                "ssh_user": None,
                "ssh_port": 22,
                "description": "",
                "tags": [],
                "os": None,
                "notes": [],
                "created_at": now(),
                "updated_at": now(),
            }
            dev.update({k: v for k, v in fields.items() if k in DEVICE_FIELDS and v is not None})
            data["devices"][key] = dev
            return dev

    def update(self, name: str, **fields: Any) -> dict[str, Any]:
        with self._locked(True) as data:
            dev = self._get(data, name)
            changes = {k: v for k, v in fields.items() if k in DEVICE_FIELDS and v is not None}
            if not changes:
                raise HarnessError("no fields to update")
            dev.update(changes)
            dev["updated_at"] = now()
            return dev

    def remove(self, name: str) -> None:
        with self._locked(True) as data:
            self._get(data, name)
            del data["devices"][norm(name)]

    # ---- notes ---------------------------------------------------------
    def add_note(self, name: str, text: str, category: str = "other", author: str | None = None) -> dict[str, Any]:
        if category not in NOTE_CATEGORIES:
            raise HarnessError(f"category must be one of {NOTE_CATEGORIES}")
        if not text.strip():
            raise HarnessError("note text must not be empty")
        with self._locked(True) as data:
            dev = self._get(data, name)
            note = {
                "id": secrets.token_hex(3),
                "category": category,
                "text": text.strip(),
                "author": author or "agent",
                "created_at": now(),
                "updated_at": now(),
            }
            dev["notes"].append(note)
            dev["updated_at"] = now()
            return note

    def _note(self, dev: dict[str, Any], note_id: str) -> dict[str, Any]:
        for n in dev["notes"]:
            if n["id"] == note_id:
                return n
        raise HarnessError(f"no note {note_id!r} on device {dev['name']!r}")

    def update_note(self, name: str, note_id: str, text: str | None = None, category: str | None = None) -> dict[str, Any]:
        if category is not None and category not in NOTE_CATEGORIES:
            raise HarnessError(f"category must be one of {NOTE_CATEGORIES}")
        with self._locked(True) as data:
            dev = self._get(data, name)
            note = self._note(dev, note_id)
            if text is not None:
                note["text"] = text.strip()
            if category is not None:
                note["category"] = category
            note["updated_at"] = dev["updated_at"] = now()
            return note

    def delete_note(self, name: str, note_id: str) -> None:
        with self._locked(True) as data:
            dev = self._get(data, name)
            dev["notes"].remove(self._note(dev, note_id))
            dev["updated_at"] = now()

    def search(self, query: str) -> list[dict[str, Any]]:
        q = query.lower()
        hits = []
        for dev in self.list():
            fields = [dev["name"], dev["host"], dev["description"], dev.get("os") or "", " ".join(dev["tags"])]
            matched_notes = [n for n in dev["notes"] if q in n["text"].lower()]
            if matched_notes or any(q in f.lower() for f in fields):
                hits.append({"device": dev["name"], "description": dev["description"], "matching_notes": matched_notes})
        return hits
