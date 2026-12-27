"""Cross-platform file locking for JSON stores (POSIX fcntl + Windows msvcrt)."""

from __future__ import annotations

import os
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]

try:
    import msvcrt
except ImportError:  # POSIX
    msvcrt = None  # type: ignore[assignment]

_GUARD = threading.Lock()
_PATH_LOCKS: dict[str, threading.RLock] = {}


def _thread_lock(path: Path) -> threading.RLock:
    key = str(path.resolve())
    with _GUARD:
        lock = _PATH_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _PATH_LOCKS[key] = lock
        return lock


@contextmanager
def file_lock(lock_path: Path, exclusive: bool = True) -> Iterator[None]:
    """Acquire an in-process and cross-process advisory lock on `lock_path`."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    tlock = _thread_lock(lock_path)
    with tlock:
        if fcntl is not None:
            with open(lock_path, "a+") as f:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
                try:
                    yield
                finally:
                    fcntl.flock(f.fileno(), fcntl.LOCK_UN)
            return

        if msvcrt is not None:
            with open(lock_path, "a+b") as f:
                if f.tell() == 0:
                    f.write(b"\0")
                    f.flush()
                f.seek(0)
                deadline = time.monotonic() + 30.0
                locked = False
                while not locked:
                    try:
                        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                        locked = True
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    f.seek(0)
                    try:
                        msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
                    except OSError:
                        pass
            return

        yield
