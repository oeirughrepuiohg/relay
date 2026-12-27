"""Collect successful desktop builds and hash the final (possibly re-signed) packages."""
from base64 import b64encode
from datetime import datetime, timezone
import hashlib
from pathlib import Path

version = Path("version").read_text().strip()
out = Path("out")
out.mkdir()
for package in Path("packages").glob("desktop-*/*"):
    dest = out / package.name
    if dest.exists():
        raise SystemExit(f"Duplicate release asset: {package.name}")
    package.rename(dest)

if not any(out.glob("*.AppImage")) and not any(out.glob("*.exe")) and not any(out.glob("*.zip")):
    raise SystemExit("No desktop packages succeeded")

# Electron falls back to the first file if an architecture is missing.
# Keep single-architecture downloads available without offering a mismatched update.
for feed, arches, extensions in (
    ("nightly.yml", ("x64", "arm64"), ("exe",)),
    ("nightly-mac.yml", ("arm64", "x64"), ("zip", "dmg")),
):
    files = [out / f"Relay-{version}-{arch}.{ext}" for arch in arches for ext in extensions]
    if not all(path.is_file() for path in files):
        print(f"::warning::Skipping incomplete update feed {feed}")
        continue
    lines = [f"version: '{version}'", "files:"]
    for path in files:
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha512").digest()
        lines.extend([f"  - url: {path.name}",
                      f"    sha512: {b64encode(digest).decode()}",
                      f"    size: {path.stat().st_size}"])
    release_date = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    lines.append(f"releaseDate: '{release_date}'")
    (out / feed).write_text("\n".join(lines) + "\n")
