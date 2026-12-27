"""Relay Machines hub package."""

from __future__ import annotations

from importlib import metadata

FALLBACK_VERSION = "0.3.0"

try:
    __version__ = metadata.version("relay-machines")
except metadata.PackageNotFoundError:
    __version__ = FALLBACK_VERSION
