"""Print the GitHub release body consumed by Relay's desktop updater."""
import json
from pathlib import Path
import re
from subprocess import check_output
import sys
from urllib.request import urlopen


def git(*args):
    return check_output(["git", *args], text=True).strip()


tag = "v" + Path("version").read_text().strip()
pin = Path("upstream").read_text().strip()
previous = git("describe", "--tags", "--abbrev=0", "--match", "v*-nightly.*",
               "--exclude", tag, "--always")
has_release = previous.startswith("v")
old_pin = git("show", previous + ":upstream") if has_release else None
subjects = git("log", "--format=%s", previous + "..HEAD" if has_release else "HEAD",
               "--", "*.patch", "machines", "brand.py", "*.ts", "icons", "relay.svg")
items = []
for subject in subjects.splitlines():
    if re.match(r"Build Relay.* from v|^(ci|docs|test|chore)(\(.+?\))?:", subject, re.I):
        continue
    subject = re.sub(r"^\w+(?:\([^)]+\))?!?:\s+", "", subject)
    subject = subject.removesuffix(" [skip ci]").rstrip(".")
    items.append(f"- {subject[:1].upper()}{subject[1:]}.")

upstream = "https://github.com/pingdotgg/t3code"
if items:
    print("## Relay\n")
    print(*dict.fromkeys(items), sep="\n")
if pin != old_pin:
    print("\n## T3 Code highlights\n")
    try:
        with urlopen(f"https://api.github.com/repos/pingdotgg/t3code/releases/tags/{tag}",
                     timeout=15) as response:
            body = json.load(response).get("body") or ""
    except (OSError, ValueError) as error:
        print(f"Upstream highlights unavailable for {tag}: {error}", file=sys.stderr)
        body = ""
    summary, _, details = body.partition("<details>")
    highlights = re.findall(r"^[-*] (.+)$", summary, re.M)
    if not highlights:
        highlights = re.findall(r"^[-*] (?:fix|feat)(?:\([^)]+\))?: (.+?) by @", details, re.M)
    for highlight in highlights[:5]:
        print(f"- **T3 Code** · {highlight}")
    if not highlights:
        print(f"- Updated the T3 Code base to {tag} ({pin[:8]}).")
elif not items:
    print(f"- Rebuilt Relay {tag} with the same T3 Code base ({pin[:8]}).")

# The desktop parser treats this exact disclosure as the end of the summary.
print("\n<details>\n<summary>Full changelog</summary>\n")
if has_release:
    print(f"- [Relay changes](https://github.com/oeirughrepuiohg/relay/compare/{previous}...{tag})")
if old_pin and pin != old_pin:
    print(f"- [All upstream changes]({upstream}/compare/{old_pin}...{pin})")
if pin != old_pin:
    print(f"- [T3 Code release notes]({upstream}/releases/tag/{tag})")
print("\n</details>\n\nRelay is an unofficial fork of T3 Code. Windows installers are unsigned. macOS builds are ad-hoc signed and not notarized.")
print("Windows, Intel Mac, Linux ARM64, DMG and DEB packages are experimental.")
