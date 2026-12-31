"""Apply Relay desktop identity to the pinned source before compilation."""
from pathlib import Path
import re
import shutil

from translations import keep_translations

RELAY_WORDMARK_PATH = "M18 92 54 38H74L38 92ZM48 92 68 61H91L80 78 95 92H71L65 86 61 92ZM104 47A10 10 0 1 1 84 47A10 10 0 1 1 104 47Z"


def brand(text):
    return text.replace("T3 Code", "Relay").replace("T3%20Code", "Relay").replace("T3-Code-", "Relay-")


root = Path(__file__).parent
for app in ("apps/web", "apps/desktop"):
    keep_translations(app, brand)
for directory in ("apps/server/src/config.ts", "apps/web/src", "apps/desktop/src", "apps/web/public", "apps/web/index.html",
                  "apps/desktop/resources/installer.nsh", "scripts/build-desktop-artifact.ts",
                  # The rest of packages/ keeps upstream's name. keep_translations covers any message branded here.
                  "packages/client-runtime/src/contractLabels.ts", "packages/contracts/src/managedPolicy.ts",
                  "packages/client-runtime/src/state/projectRemoval.ts",
                  "packages/client-runtime/src/environmentIdentity.ts",
                  "packages/client-runtime/src/settingsSaveQueue.ts",
                  "packages/client-runtime/src/updateServers.ts",
                  "packages/client-runtime/src/keybindingIssues.ts",
                  # These expect the messages above.
                  "apps/server/src/cli/update.test.ts", "apps/server/src/cloud/selfUpdate.test.ts"):
    base = Path(directory)
    for p in base.rglob("*") if base.is_dir() else [base]:
        if p.suffix not in (".ts", ".tsx", ".html", ".webmanifest", ".json", ".jsx", ".nsh"):
            continue
        s = p.read_text()
        result = brand(s)
        if p.name == "DesktopEnvironment.ts":
            result = result.replace('"com.t3tools.t3code', '"io.github.oeirughrepuiohg.relay')
        if p.name in ("DesktopUpdates.ts", "updatesTestHarness.ts"):
            # The updater asks dpkg whether it owns this app, under the package name set below.
            result = result.replace("/var/lib/dpkg/info/t3code.list", "/var/lib/dpkg/info/relay-desktop.list")
        if p.name == "DesktopUpdates.test.ts":
            # Squirrel keeps its state in a folder named after the macOS app id.
            result = result.replace("/com.t3tools.t3code.ShipIt/", "/io.github.oeirughrepuiohg.relay.ShipIt/")
        if p.name == "build-desktop-artifact.ts":
            # Electron uses the package name for the shared catalog’s macOS Keychain storage.
            result = (result.replace('const DESKTOP_APP_ID = "com.t3tools.t3code"', 'const DESKTOP_APP_ID = "io.github.oeirughrepuiohg.relay"')
                      .replace('name: "t3code",','name: options.platform === "mac" ? "t3code" : "relay-desktop",')
                      .replace('executableName: "t3code"', 'executableName: "relay-desktop"')
                      .replace('T3 Tools <hello@t3.codes>', 'Relay contributors <254573315+oeirughrepuiohg@users.noreply.github.com>')
                      .replace('/usr/share/doc/t3code/', '/usr/share/doc/relay-desktop/')
                      .replace('/usr/share/metainfo/com.t3tools.t3code.', '/usr/share/metainfo/io.github.oeirughrepuiohg.relay.')
                      .replace('homepage: "https://t3.codes"', 'homepage: "https://github.com/oeirughrepuiohg/relay"')
                      .replace('author: "T3 Tools"', 'author: "Relay contributors"')
                      .replace(
                          '  "!apps/desktop/prod-resources/apple-speech",\n  "!apps/desktop/prod-resources/apple-speech/**/*",',
                          '  "!apps/desktop/prod-resources/apple-speech",\n  "!apps/desktop/prod-resources/apple-speech/**/*",\n  "!apps/desktop/resources/relay-hub",\n  "!apps/desktop/resources/relay-hub/**/*",\n  "!apps/desktop/prod-resources/relay-hub",\n  "!apps/desktop/prod-resources/relay-hub/**/*",\n  "!apps/desktop/resources/computer-use",\n  "!apps/desktop/resources/computer-use/**/*",\n  "!apps/desktop/prod-resources/computer-use",\n  "!apps/desktop/prod-resources/computer-use/**/*",',
                      )
                      .replace(
                          'export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 90;',
                          'export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 120;',
                      )
                      .replace(
                          '  {\n    from: "apps/desktop/prod-resources/resource-monitor",\n    to: "resource-monitor",\n  },\n] as const;',
                          '  {\n    from: "apps/desktop/prod-resources/resource-monitor",\n    to: "resource-monitor",\n  },\n  {\n    from: "apps/desktop/prod-resources/relay-hub",\n    to: "relay-hub",\n  },\n  {\n    from: "apps/desktop/prod-resources/computer-use",\n    to: "computer-use",\n  },\n] as const;',
                      ))
        if result != s:
            p.write_text(result)
if 'export const serverAppName = "Relay";' not in Path("apps/server/src/config.ts").read_text():
    raise SystemExit("Missing Relay server telemetry lock")
if '"io.github.oeirughrepuiohg.relay"' not in Path("apps/desktop/src/app/DesktopEnvironment.ts").read_text():
    raise SystemExit("Missing Relay Windows AppUserModelId branding")
if "/var/lib/dpkg/info/relay-desktop.list" not in Path("apps/desktop/src/updates/DesktopUpdates.ts").read_text():
    raise SystemExit("Missing Relay Linux package name in the updater")
for path in ("packages/client-runtime/src/contractLabels.ts", "packages/contracts/src/managedPolicy.ts"):
    if "manages Relay updates" not in Path(path).read_text():
        raise SystemExit(f"Missing Relay name in managed update messages: {path}")
installer_nsh = Path("apps/desktop/resources/installer.nsh").read_text()
if "'Relay (Nightly)'" not in installer_nsh or "T3 Code" in installer_nsh:
    raise SystemExit("Missing Relay Windows installer branding")
build_script = Path("scripts/build-desktop-artifact.ts").read_text()
for needle in (
    'const DESKTOP_APP_ID = "io.github.oeirughrepuiohg.relay"',
    'name: options.platform === "mac" ? "t3code" : "relay-desktop",',
    'executableName: "relay-desktop"',
    '/usr/share/metainfo/io.github.oeirughrepuiohg.relay.metainfo.xml',
    'export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 120;',
    'from: "apps/desktop/prod-resources/relay-hub"',
    'from: "apps/desktop/prod-resources/computer-use"',
):
    if needle not in build_script:
        raise SystemExit(f"Missing Relay packaging branding: {needle}")
# macOS 26 and newer use this compiled catalog instead of the .icns made from Relay's PNGs, and it holds T3's icon.
build_script, removed = re.subn(
    r'\n      // Without an asset catalog,[^\n]*\n      extraResources: \[\n.*?\n      \],|\n        CFBundleIconName: "app-icon",',
    "", build_script, flags=re.S)
if removed != 2 or "Assets.car" in build_script or "CFBundleIconName" in build_script:
    raise SystemExit("Failed to drop T3's macOS icon catalog")
Path("scripts/build-desktop-artifact.ts").write_text(build_script)
word = Path("apps/web/src/components/t3WordmarkPath.ts")
word.write_text(word.read_text().split("export const T3_WORDMARK_PATH =")[0] +
    f'export const T3_WORDMARK_PATH = "{RELAY_WORDMARK_PATH}";\n')
for path in Path("assets/nightly").glob("*.png"):
    size = next((n for n in (16,32,180,192,512) if f"-{n}x" in path.name or f"-{n}." in path.name),1024)
    shutil.copyfile(root/f"icons/{size}.png",path)
for path in Path("assets/nightly").glob("*.ico"):
    shutil.copyfile(root/"icons/relay.ico",path)

for dmg_bg in Path("apps/desktop/resources/dmg").glob("dmg-background-*.svg"):
    svg = dmg_bg.read_text()
    branded_svg, count = re.subn(r'(<path\s+d=")M33\.4509[^"]+("/>)', rf'\g<1>{RELAY_WORDMARK_PATH}\g<2>', svg)
    branded_svg = branded_svg.replace("T3 Code", "Relay")
    if count != 1 or "T3 Code" in branded_svg:
        raise SystemExit(f"Failed to brand DMG background: {dmg_bg}")
    dmg_bg.write_text(branded_svg)

# The Intel Mac app runs under Rosetta on the Apple Silicon runner and can need more than two minutes.
cache_script = Path("scripts/prepare-server-compile-cache.cjs")
cache_text = cache_script.read_text()
if cache_text.count("timeout: 120000") != 1:
    raise SystemExit("Missing server compile cache timeout")
cache_script.write_text(cache_text.replace("timeout: 120000", "timeout: 300000"))

metadata = Path("apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml")
metadata_text = (metadata.read_text()
                 .replace("com.t3tools.t3code", "io.github.oeirughrepuiohg.relay")
                 .replace("com.t3tools", "io.github.oeirughrepuiohg")
                 .replace("T3 Tools Inc.", "Relay contributors")
                 .replace("T3 Code", "Relay")
                 .replace("https://t3.codes", "https://github.com/oeirughrepuiohg/relay")
                 .replace("pingdotgg/t3code", "oeirughrepuiohg/relay")
                 .replace("t3code", "relay-desktop"))
if "io.github.oeirughrepuiohg.relay" not in metadata_text or "t3code" in metadata_text.lower():
    raise SystemExit("Failed to brand Linux AppStream metadata")
metadata.write_text(metadata_text)
