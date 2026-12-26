"""Apply Relay desktop identity to the pinned source before compilation."""
from pathlib import Path
import shutil

root = Path(__file__).parent
for directory in ("apps/server/src/config.ts", "apps/web/src", "apps/desktop/src", "apps/web/public", "apps/web/index.html",
                  "scripts/build-desktop-artifact.ts"):
    base = Path(directory)
    for p in base.rglob("*") if base.is_dir() else [base]:
        if p.suffix not in (".ts", ".tsx", ".html", ".webmanifest", ".json", ".jsx"):
            continue
        s = p.read_text()
        result = s.replace("T3 Code", "Relay").replace("T3-Code-", "Relay-")
        if p.name == "build-desktop-artifact.ts":
            # Electron uses the package name for the shared catalog’s macOS Keychain storage.
            result = (result.replace('const DESKTOP_APP_ID = "com.t3tools.t3code"', 'const DESKTOP_APP_ID = "io.github.oeirughrepuiohg.relay"')
                      .replace('name: "t3code",','name: options.platform === "mac" ? "t3code" : "relay-desktop",')
                      .replace('target === "AppImage" ? [target, "deb"] : [target]', '[target]')
                      .replace('homepage: "https://t3.codes"', 'homepage: "https://github.com/oeirughrepuiohg/relay"')
                      .replace('author: "T3 Tools"', 'author: "Relay contributors"'))
        if result != s:
            p.write_text(result)
if 'export const serverAppName = "Relay";' not in Path("apps/server/src/config.ts").read_text():
    raise SystemExit("Missing Relay server telemetry lock")
word = Path("apps/web/src/components/t3WordmarkPath.ts")
word.write_text(word.read_text().split("export const T3_WORDMARK_PATH =")[0] +
    'export const T3_WORDMARK_PATH = "M18 92 54 38H74L38 92ZM48 92 68 61H91L80 78 95 92H71L65 86 61 92ZM104 47A10 10 0 1 1 84 47A10 10 0 1 1 104 47Z";\n')
for path in Path("assets/nightly").glob("*.png"):
    size = next((n for n in (16,32,180,192,512) if f"-{n}x" in path.name or f"-{n}." in path.name),1024)
    shutil.copyfile(root/f"icons/{size}.png",path)
for path in Path("assets/nightly").glob("*.ico"):
    shutil.copyfile(root/"icons/relay.ico",path)
