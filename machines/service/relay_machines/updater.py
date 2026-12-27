"""Self-updater for the Relay Machines hub service.

Downloads the pinned official Relay repository archive (or a local source override
from HUB_UPDATE_SOURCE), safely extracts only ``machines/service``, installs it
into the current Python environment, and verifies imports before restart.
"""

from __future__ import annotations

import importlib.metadata
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from . import FALLBACK_VERSION

PACKAGE_NAME = "relay-machines"
GITHUB_ARCHIVE_BASE = "https://github.com/oeirughrepuiohg/relay/archive"
MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
_REF_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._/-]{0,119}$")
_VERSION_RE = re.compile(r'^version\s*=\s*"([^"]+)"', re.MULTILINE)
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_update_lock = threading.Lock()


class UpdateError(RuntimeError):
    """Raised when a hub self-update cannot proceed or fails."""


class UpdateInProgressError(UpdateError):
    """Raised when another update is already running."""


def is_updating() -> bool:
    return _update_lock.locked()


def installed_version() -> str:
    try:
        return importlib.metadata.version(PACKAGE_NAME)
    except importlib.metadata.PackageNotFoundError:
        pyproject = Path(__file__).resolve().parent.parent / "pyproject.toml"
        if pyproject.is_file():
            match = _VERSION_RE.search(pyproject.read_text(encoding="utf-8"))
            if match:
                return match.group(1)
        return FALLBACK_VERSION


def install_mode() -> str:
    if Path("/.dockerenv").exists():
        return "docker"
    if sys.prefix != sys.base_prefix:
        return "venv"
    return "system"


def _package_install_dir() -> Path:
    return Path(__file__).resolve().parent.parent


def _is_shadowed_by_cwd() -> bool:
    try:
        cwd = Path.cwd().resolve()
        pkg_parent = _package_install_dir().resolve()
        return cwd == pkg_parent and (cwd / "relay_machines").is_dir() and "site-packages" not in str(pkg_parent)
    except OSError:
        return False


def can_self_update() -> bool:
    raw = os.environ.get("HUB_SELF_UPDATE")
    if raw is not None and raw.strip().lower() in ("0", "false", "no", "off"):
        return False
    if _is_shadowed_by_cwd():
        return False
    pkg_parent = _package_install_dir()
    if not os.access(pkg_parent, os.W_OK):
        return False
    has_uv = shutil.which("uv") is not None and sys.prefix != sys.base_prefix
    has_pip = importlib.util.find_spec("pip") is not None
    return has_uv or has_pip


def validate_ref(ref: str | None) -> str | None:
    if ref is None:
        return None
    cleaned = ref.strip()
    if not cleaned:
        return None
    if not _REF_RE.match(cleaned) or ".." in cleaned or "//" in cleaned or cleaned.endswith(("/", ".")):
        raise UpdateError(f"invalid update ref: {ref!r}")
    return cleaned


def candidate_archive_urls(ref: str | None) -> list[tuple[str, str]]:
    """Return ordered (ref_label, archive_url) candidates pinned to the official Relay repo."""
    validated = validate_ref(ref)
    main_entry = ("refs/heads/main", f"{GITHUB_ARCHIVE_BASE}/refs/heads/main.tar.gz")
    if validated is None:
        return [main_entry]
    if validated.startswith(("refs/tags/", "refs/heads/")):
        entry = (validated, f"{GITHUB_ARCHIVE_BASE}/{validated}.tar.gz")
        return [entry] if entry == main_entry else [entry, main_entry]
    candidates: list[tuple[str, str]] = [
        (f"refs/tags/{validated}", f"{GITHUB_ARCHIVE_BASE}/refs/tags/{validated}.tar.gz"),
    ]
    if not validated.startswith("v"):
        candidates.append((f"refs/tags/v{validated}", f"{GITHUB_ARCHIVE_BASE}/refs/tags/v{validated}.tar.gz"))
    candidates.append(main_entry)
    return candidates


def _download_archive(url: str, dest_path: Path, timeout: int = 45) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": f"relay-machines/{installed_version()}"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        total = 0
        with dest_path.open("wb") as out:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_ARCHIVE_BYTES:
                    raise UpdateError("update archive exceeded maximum allowed size")
                out.write(chunk)


def extract_service_subdir(tar_path: Path, dest_dir: Path) -> Path:
    """Safely extract only ``*/machines/service/...`` from a GitHub source tarball."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest_dir.resolve()
    extracted_files = 0
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf.getmembers():
            if not (member.isfile() or member.isdir()):
                continue
            parts = Path(member.name).parts
            if len(parts) < 4 or parts[1] != "machines" or parts[2] != "service":
                continue
            rel_parts = parts[3:]
            if any(part in ("", ".", "..") for part in rel_parts):
                raise UpdateError(f"unsafe path in update archive: {member.name!r}")
            target = (dest_resolved / Path(*rel_parts)).resolve()
            if dest_resolved != target and dest_resolved not in target.parents:
                raise UpdateError(f"path traversal detected in update archive: {member.name!r}")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            with src, target.open("wb") as out:
                shutil.copyfileobj(src, out)
            extracted_files += 1
    if extracted_files == 0 or not (dest_resolved / "pyproject.toml").is_file() or not (dest_resolved / "relay_machines" / "hub.py").is_file():
        raise UpdateError("update archive does not contain a valid machines/service package")
    return dest_resolved


def _run_cmd(cmd: list[str], timeout: int = 240) -> subprocess.CompletedProcess[str]:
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
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise UpdateError(detail[-600:])
    return proc


def _install_from_dir(service_dir: Path) -> None:
    uv = shutil.which("uv")
    if uv and sys.prefix != sys.base_prefix:
        _run_cmd([
            uv, "pip", "install",
            "--python", sys.executable,
            "--upgrade",
            "--reinstall-package", PACKAGE_NAME,
            str(service_dir),
        ])
        return
    # Upgrade dependencies if needed, then force-reinstall the package itself so same-version updates apply.
    _run_cmd([sys.executable, "-m", "pip", "install", "--no-cache-dir", "--upgrade", str(service_dir)])
    _run_cmd([sys.executable, "-m", "pip", "install", "--no-cache-dir", "--no-deps", "--force-reinstall", str(service_dir)])


def _verify_installation() -> str:
    proc = _run_cmd(
        [
            sys.executable,
            "-c",
            "import importlib.metadata, relay_machines.hub, relay_machines.theme_sync, relay_machines.updater; "
            f"print(importlib.metadata.version({PACKAGE_NAME!r}))",
        ],
        timeout=30,
    )
    ver = proc.stdout.strip().splitlines()[-1].strip() if proc.stdout.strip() else ""
    return ver or FALLBACK_VERSION


def perform_update(ref: str | None = None, source_override: str | None = None) -> dict[str, Any]:
    """Download, install, and verify an updated relay-machines package."""
    if not _update_lock.acquire(blocking=False):
        raise UpdateInProgressError("an update is already in progress")
    try:
        if not can_self_update():
            raise UpdateError("this hub installation cannot self-update in place")
        previous = installed_version()
        local_override = source_override or os.environ.get("HUB_UPDATE_SOURCE")
        used_ref = validate_ref(ref) or "refs/heads/main"

        with tempfile.TemporaryDirectory(prefix="relay-machines-update-") as tmp:
            tmp_path = Path(tmp)
            if local_override:
                src_path = Path(local_override).expanduser().resolve()
                if not (src_path / "pyproject.toml").is_file():
                    raise UpdateError(f"update source is missing pyproject.toml: {src_path}")
                service_dir = src_path
                used_ref = "local"
            else:
                tar_path = tmp_path / "relay.tar.gz"
                last_err: Exception | None = None
                downloaded_ref: str | None = None
                for ref_label, url in candidate_archive_urls(ref):
                    try:
                        _download_archive(url, tar_path)
                        downloaded_ref = ref_label
                        break
                    except urllib.error.HTTPError as exc:
                        last_err = exc
                        if exc.code == 404:
                            continue
                        raise UpdateError(f"failed to download update ({exc.code}): {exc.reason}") from exc
                    except (OSError, urllib.error.URLError) as exc:
                        last_err = exc
                        raise UpdateError(f"failed to download update: {exc}") from exc
                if downloaded_ref is None:
                    raise UpdateError(f"could not download update archive: {last_err}")
                used_ref = downloaded_ref
                service_dir = extract_service_subdir(tar_path, tmp_path / "service")

            _install_from_dir(service_dir)
            new_version = _verify_installation()

        return {
            "ok": True,
            "previous_version": previous,
            "version": new_version,
            "ref": used_ref,
            "restarting": True,
        }
    finally:
        _update_lock.release()
