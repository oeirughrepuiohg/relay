#!/usr/bin/env python3
"""Assemble the Relay source tree, and write edits made in it back to this repo.

  tree.py assemble DIR              pinned upstream + patches + added files + brand.py
  tree.py save DIR [--into PATCH]   write edits made in DIR back into the patches and added files
  tree.py rebase DIR COMMIT         move the patches in DIR onto another upstream commit
  tree.py check DIR                 type check and test what Relay changes (needs `vp install` in DIR)

DIR is a git repo with HEAD at the pinned upstream commit, because the build bakes HEAD into the app.
Its refs/relay/ hold what was assembled: one commit per patch, `added` (all patches and added files)
and `branded` (the finished tree), so `git diff refs/relay/branded` shows unsaved edits.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

OVERLAY = Path(__file__).resolve().parent
UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git"

# Applied in this order. A new patch starts as an empty file listed here.
PATCHES = ["relay", "mac-update", "machines", "settings", "cloud-agents", "agents", "computer-use"]
LAYERS = [*PATCHES, "added"]

METHODS = "apps/desktop/src/ipc/methods"
SETTINGS = "apps/web/src/components/settings"
SIDEBAR = "apps/web/src/components/sidebar"
MCP = "apps/web/src/components/mcp"
CHAT = "apps/web/src/components/chat"
ONBOARDING = "apps/web/src/components/onboarding"
HUB = "apps/desktop/resources/relay-hub"
COMPUTER_USE = "apps/desktop/resources/computer-use"

# Files and folders of this repo copied into a folder of the tree.
ADDED = {
    "machines/machineFeed.ts": METHODS,
    "machines/hubManager.ts": METHODS,
    "machines/relayMachines.ts": METHODS,
    "machines/cloudAgents.ts": METHODS,
    "machines/cloudAgentGateway.ts": METHODS,
    "machines/machineTray.ts": "apps/desktop/src/app",
    "machines/MachineConnections.tsx": SETTINGS,
    "machines/MachinesPage.tsx": SETTINGS,
    "machines/PairedClients.tsx": SETTINGS,
    "machines/SharingSettings.tsx": SETTINGS,
    "machines/HubSettings.tsx": SETTINGS,
    "machines/themeSync.ts": SETTINGS,
    "machines/ThemeSyncRow.tsx": SETTINGS,
    "machines/RelayMachines.tsx": SIDEBAR,
    "machines/machineAssociations.ts": SIDEBAR,
    "machines/hubUpdate.ts": SIDEBAR,
    "machines/CloudAgents.tsx": MCP,
    "edits/EditCards.tsx": CHAT,
    "settings/UpstreamOnly.tsx": SETTINGS,
    "settings/relaySettingsSearch.ts": SETTINGS,
    "settings/RelayAboutSections.tsx": SETTINGS,
    "settings/RelayTelemetrySettings.tsx": SETTINGS,
    "settings/GuestLinksInUse.tsx": SETTINGS,
    "settings/DiagnosticsExport.tsx": SETTINGS,
    "settings/diagnosticsReport.ts": SETTINGS,
    "settings/FeedbackOffCard.tsx": CHAT,
    "settings/RelayTelemetryNotice.tsx": ONBOARDING,
    "settings/relayTelemetryFleet.ts": "apps/web/src/lib",
    "relayMac.ts": "apps/desktop/src/updates",
    "relayChannel.ts": "apps/desktop/src/updates",
    "machines/service/pyproject.toml": HUB,
    "machines/service/LICENSE": HUB,
    "machines/service/README.md": HUB,
    "machines/service/report.py": HUB,
    "machines/service/relay_machines": HUB,
    "computer-use/computerUse.ts": METHODS,
    "computer-use/ComputerUseSection.tsx": SETTINGS,
    "computer-use/server.mjs": COMPUTER_USE,
}
# Left out by --no-tests, which packaging uses: everything under resources/ ships in the app.
ADDED_TESTS = {
    "relayUpdates.test.ts": "apps/desktop/src/updates",
    "machines/machineFeed.test.ts": METHODS,
    "machines/cloudAgents.test.ts": METHODS,
    "machines/cloudAgentsService.ts": METHODS,  # Run from this repo, never shipped; here to be type checked.
    "machines/MachineConnections.browser.test.tsx": SETTINGS,
    "machines/ThemeSync.browser.test.tsx": SETTINGS,
    "machines/RelayMachines.browser.test.tsx": SIDEBAR,
    "machines/CloudAgents.browser.test.tsx": MCP,
    "machines/UseInAnotherAppDialog.browser.test.tsx": MCP,
    "machines/service/test_hub_setup.py": HUB,
    "machines/service/test_theme_sync.py": HUB,
    "computer-use/computerUse.test.ts": METHODS,
    "computer-use/ComputerUseSection.browser.test.tsx": SETTINGS,
    "computer-use/server.test.mjs": COMPUTER_USE,
}
NOT_SOURCE = shutil.ignore_patterns("__pycache__", ".DS_Store", "*.pyc")
TEST = re.compile(r"\.test\.[cm]?[jt]sx?$")

# The user's own git settings (hooks, signing, diff format) must not change a tree or a patch.
GIT_ENV = {
    **{key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    **{f"GIT_{who}_{key}": value for who in ("AUTHOR", "COMMITTER")
       for key, value in (("NAME", "Relay"), ("EMAIL", "relay@localhost"), ("DATE", "2000-01-01T00:00:00Z"))},
}


def git(tree, *args, input=None, env=None):
    done = subprocess.run(["git", "-C", str(tree), *args], input=input, env={**GIT_ENV, **(env or {})},
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if done.returncode:
        raise SystemExit(f"git {' '.join(args[:4])} failed:\n{done.stderr.decode(errors='replace')}")
    return done.stdout


def git_line(tree, *args, **options):
    return git(tree, *args, **options).decode().strip()


def pinned(overlay):
    return (overlay / "upstream").read_text().strip()


def patch_file(overlay, name):
    return overlay / f"{name}.patch"


def added_files(tests):
    return {**ADDED, **ADDED_TESTS} if tests else ADDED


def fingerprint(overlay, tests):
    """Changes when anything the tree is assembled from changes."""
    digest = hashlib.sha256()
    names = ["upstream", "brand.py", "translations.py", "icons", *(f"{name}.patch" for name in PATCHES), *added_files(tests)]
    for name in names:
        path = overlay / name
        files = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
        for file in files:
            if file.suffix != ".pyc" and file.name != ".DS_Store":
                digest.update(f"{file.relative_to(overlay)}\0".encode() + file.read_bytes() + b"\0")
    return digest.hexdigest()


def commit(tree, name):
    git(tree, "commit", "-q", "--allow-empty", "-m", name)
    git(tree, "update-ref", f"refs/relay/{name}", "HEAD")


def apply_layers(overlay, tree, tests):
    """Commit each patch, then the added files, on top of the checked-out upstream commit."""
    for name in PATCHES:
        patch = patch_file(overlay, name)
        if patch.stat().st_size:
            git(tree, "apply", "--index", str(patch))
        commit(tree, name)
    for source, folder in added_files(tests).items():
        target = tree / folder / Path(source).name
        target.parent.mkdir(parents=True, exist_ok=True)
        if (overlay / source).is_dir():
            shutil.copytree(overlay / source, target, ignore=NOT_SOURCE)
        else:
            shutil.copy(overlay / source, target)
        git(tree, "add", "-f", "--", str(target.relative_to(tree)))
    commit(tree, "added")


def brand(overlay, tree, tests):
    """Finish a tree whose HEAD is the `added` layer."""
    done = subprocess.run([sys.executable, str(overlay / "brand.py")], cwd=tree,
                          env={**os.environ, "PYTHONUTF8": "1"})
    if done.returncode:
        raise SystemExit("brand.py failed on this tree.")
    git(tree, "add", "-u")
    commit(tree, "branded")
    upstream = pinned(overlay)
    git(tree, "update-ref", "refs/relay/upstream", upstream)
    git(tree, "config", "relay.tests", str(tests).lower())
    git(tree, "config", "relay.fingerprint", fingerprint(overlay, tests))
    git(tree, "checkout", "-q", "--detach")
    git(tree, "reset", "-q", upstream)


def init(tree):
    git(tree, "init", "-q")
    git(tree, "config", "core.autocrlf", "false")
    git(tree, "config", "core.longpaths", "true")
    git(tree, "remote", "add", "origin", UPSTREAM_URL)


def fetch(tree, commit_name):
    git(tree, "fetch", "-q", "--no-tags", "--depth=1", "origin", commit_name)
    return git_line(tree, "rev-parse", "FETCH_HEAD^{commit}")


def assemble(tree, tests):
    if tree != OVERLAY and OVERLAY in tree.parents:
        raise SystemExit("DIR can't be inside the Relay repo.")
    # CI checks this repo out inside the folder it builds in.
    if tree == OVERLAY or tree.exists() and any(p != OVERLAY for p in tree.iterdir()):
        raise SystemExit(f"{tree} is not empty. Assemble into a new folder.")
    tree.mkdir(parents=True, exist_ok=True)
    init(tree)
    git(tree, "checkout", "-q", "--detach", fetch(tree, pinned(OVERLAY)))
    apply_layers(OVERLAY, tree, tests)
    brand(OVERLAY, tree, tests)
    print(f"Assembled {pinned(OVERLAY)[:12]} with {len(PATCHES)} patches in {tree}")


def snapshot(tree):
    """The working files of a tree as a git tree id."""
    with tempfile.TemporaryDirectory() as temp:
        env = {"GIT_INDEX_FILE": f"{temp}/index"}
        git(tree, "read-tree", "refs/relay/branded", env=env)
        skip = [":(exclude,glob)**/__pycache__/**", ":(exclude,glob)**/.DS_Store"]
        if tree in OVERLAY.parents:
            skip.append(f":(exclude,top){OVERLAY.relative_to(tree)}")
        git(tree, "add", "-A", "--", ".", *skip, env=env)
        return git_line(tree, "write-tree", env=env)


def changes(tree, old, new):
    """{path: (old mode, new mode, old blob, new blob)} between two trees; a missing side has mode 000000."""
    fields = git(tree, "diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", old, new).decode().split("\0")
    return {path: tuple(entry[1:].split()[:4]) for entry, path in zip(fields[::2], fields[1::2])}


def blob(tree, treeish, path):
    """(mode, id) of a file, or None."""
    entry = git(tree, "ls-tree", treeish, "--", path).decode().split()
    return (entry[0], entry[2]) if entry else None


def with_file(tree, treeish, path, entry):
    with tempfile.TemporaryDirectory() as temp:
        env = {"GIT_INDEX_FILE": f"{temp}/index"}
        git(tree, "read-tree", treeish, env=env)
        mode, sha = entry or ("0", "0" * 40)
        git(tree, "update-index", "--index-info", input=f"{mode} {sha}\t{path}\n".encode(), env=env)
        return git_line(tree, "write-tree", env=env)


def unbrand(tree, path, edited):
    """The content that brand.py turns into the edited file: the edit applied to the unbranded file."""
    plain, branded = (blob(tree, f"refs/relay/{name}", path) for name in ("added", "branded"))
    if not edited or not plain or not branded or plain[1] == branded[1]:
        return edited
    with tempfile.TemporaryDirectory() as temp:
        names = []
        for name, (_, sha) in (("plain", plain), ("branded", branded), ("edited", edited)):
            content = git(tree, "cat-file", "blob", sha)
            if b"\0" in content:
                raise SystemExit(f"brand.py writes {path}. Change its source in icons/ instead.")
            Path(temp, name).write_bytes(content)
            names.append(f"{temp}/{name}")
        # An edited line that brand.py had changed keeps the edited text.
        merged = git(tree, "merge-file", "-p", "--theirs", *names)
    return edited[0], git_line(tree, "hash-object", "-w", "--stdin", input=merged)


def source_of(path, tests):
    """The file of this repo that is copied to `path` in the tree, or None."""
    for source, folder in added_files(tests).items():
        target = f"{folder}/{Path(source).name}"
        if path == target:
            return source
        if (OVERLAY / source).is_dir() and path.startswith(f"{target}/"):
            return source + path[len(target):]
    return None


def place_edits(tree, tests, into):
    """New layer trees holding the edits made in the working files."""
    layers = {name: f"refs/relay/{name}" for name in LAYERS}
    parents = ["upstream", *LAYERS]
    touched = {name: changes(tree, f"refs/relay/{parent}", f"refs/relay/{name}")
               for parent, name in zip(parents, PATCHES)}
    homeless = []
    for path, (_, mode, _, sha) in changes(tree, "refs/relay/branded", snapshot(tree)).items():
        entry = unbrand(tree, path, None if mode == "000000" else (mode, sha))
        # Later patches don't touch the file, so the last one that does can take any edit.
        owner = "added" if source_of(path, tests) else next(
            (name for name in reversed(PATCHES) if path in touched[name]), into)
        if not owner:
            homeless.append(path)
            continue
        print(f"{path} -> {source_of(path, tests) or f'{owner}.patch'}")
        for name in LAYERS[LAYERS.index(owner):]:
            layers[name] = with_file(tree, layers[name], path, entry)
    if homeless:
        raise SystemExit("No patch touches these files yet. Pass --into PATCH to choose one, or list an added file "
                         "in tree.py:\n  " + "\n  ".join(homeless))
    return layers


def sections(patch):
    """{path: diff} of a patch file, in file order."""
    parts = re.split(rb"(?m)^(?=diff --git a/)", patch)
    if parts[0]:
        raise SystemExit("A patch must start with a 'diff --git' line.")
    return {re.match(rb"diff --git a/(.+) b/\1\n", part)[1].decode(): part for part in parts[1:]}


def write_overlay(tree, layers, upstream, overlay, tests):
    """Write layer trees to patches and added files. Diffs of files that did not change stay as they are."""
    old_parent, new_parent = "refs/relay/upstream", upstream
    for name in PATCHES:
        old = changes(tree, old_parent, f"refs/relay/{name}")
        new = changes(tree, new_parent, layers[name])
        kept = sections(patch_file(overlay, name).read_bytes())
        order = [path for path in kept if path in new] + sorted(path for path in new if path not in kept)
        patch_file(overlay, name).write_bytes(b"".join(
            kept[path] if path in kept and old.get(path) == new[path]
            else git(tree, "diff", "--no-renames", "--binary", "--full-index", new_parent, layers[name], "--", path)
            for path in order))
        old_parent, new_parent = f"refs/relay/{name}", layers[name]
    for path, (_, mode, _, sha) in changes(tree, "refs/relay/added", layers["added"]).items():
        source = source_of(path, tests)
        if not source:
            continue
        if mode == "000000":
            (overlay / source).unlink()
        else:
            (overlay / source).parent.mkdir(parents=True, exist_ok=True)
            (overlay / source).write_bytes(git(tree, "cat-file", "blob", sha))
            (overlay / source).chmod(int(mode[-3:], 8))
    (overlay / "upstream").write_text(f"{upstream}\n")


def save(tree, into):
    if (tree / ".git/rebase-merge").exists():
        raise SystemExit("Finish the rebase in this tree first: git rebase --continue")
    tests = git_line(tree, "config", "relay.tests") == "true"
    if git_line(tree, "config", "relay.fingerprint") != fingerprint(OVERLAY, tests):
        raise SystemExit("This repo changed after the tree was assembled, so saving would undo that change.\n"
                         "Go back to the commit the tree came from, save there, then merge.")
    rebased = git_line(tree, "rev-parse", "--abbrev-ref", "HEAD") == "relay-rebase"
    if rebased:
        if git(tree, "status", "--porcelain", "--untracked-files=no"):
            raise SystemExit("Commit the changes in this tree to one of its layers first, or undo them.")
        upstream = git_line(tree, "config", "relay.onto")
        log = git(tree, "log", "--reverse", "--format=%H %s", f"{upstream}..HEAD").decode().splitlines()
        layers = {line.split(" ", 1)[1]: line.split(" ", 1)[0] for line in log}
        if list(layers) != LAYERS or len(log) != len(LAYERS):
            raise SystemExit(f"Expected one commit per layer ({', '.join(LAYERS)}), found: {', '.join(layers)}")
        expected = git_line(tree, "rev-parse", "HEAD^{tree}")
    else:
        upstream = pinned(OVERLAY)
        layers = place_edits(tree, tests, into)
        expected = snapshot(tree)

    # Write to a copy first: nothing here changes unless the result assembles to exactly this tree.
    with tempfile.TemporaryDirectory() as temp:
        copy, trial = Path(temp, "overlay"), Path(temp, "tree")
        shutil.copytree(OVERLAY, copy, ignore=shutil.ignore_patterns(".git", "node_modules", "__pycache__"))
        write_overlay(tree, layers, upstream, copy, tests)
        trial.mkdir()
        init(trial)
        objects = git_line(tree, "rev-parse", "--path-format=absolute", "--git-path", "objects")
        (trial / ".git/objects/info/alternates").write_text(f"{objects}\n")
        shutil.copy(tree / ".git/shallow", trial / ".git/shallow")
        git(trial, "checkout", "-q", "--detach", upstream)
        apply_layers(copy, trial, tests)
        if not rebased:
            brand(copy, trial, tests)
        actual = git_line(trial, "rev-parse", f"refs/relay/{'added' if rebased else 'branded'}^{{tree}}")
        if actual != expected:
            objects = {"GIT_ALTERNATE_OBJECT_DIRECTORIES": str(trial / ".git/objects")}
            wrong = git(tree, "diff", "--name-only", expected, actual, env=objects).decode()
            raise SystemExit(f"Not saved: these edits can't be written back, usually because brand.py overwrites them:\n{wrong}")
        for source in [*(f"{name}.patch" for name in PATCHES), "upstream", *added_files(tests)]:
            replace(copy / source, OVERLAY / source)
        if not rebased:
            git(tree, "fetch", "-q", str(trial), "+refs/relay/*:refs/relay/*")
            git(tree, "config", "relay.fingerprint", fingerprint(OVERLAY, tests))
    if rebased:
        for name, layer in layers.items():
            git(tree, "update-ref", f"refs/relay/{name}", layer)
        brand(OVERLAY, tree, tests)
    print("Saved. Review with git diff.")


def replace(new, old):
    if new.is_dir():
        for file in [p for p in old.rglob("*") if p.is_file() and "__pycache__" not in p.parts]:
            if not (new / file.relative_to(old)).exists():
                file.unlink()
        for file in [p for p in new.rglob("*") if p.is_file()]:
            replace(file, old / file.relative_to(new))
    elif not old.exists() or new.read_bytes() != old.read_bytes() or new.stat().st_mode != old.stat().st_mode:
        old.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(new, old)


def rebase(tree, target):
    if snapshot(tree) != git_line(tree, "rev-parse", "refs/relay/branded^{tree}"):
        raise SystemExit("Save the edits in this tree first.")
    onto = fetch(tree, target)
    git(tree, "config", "relay.onto", onto)
    git(tree, "reset", "-q", "refs/relay/branded")
    git(tree, "checkout", "-q", "-f", "-B", "relay-rebase", "refs/relay/added")
    done = subprocess.run(["git", "-C", str(tree), "rebase", "--empty=keep", "--no-fork-point",
                           "--onto", onto, "refs/relay/upstream", "relay-rebase"], env=GIT_ENV)
    if done.returncode:
        raise SystemExit("Resolve the conflict in DIR, `git add` the files and run `git rebase --continue` there "
                         "until it is done. Then run: tree.py save DIR")
    print("Rebased without conflicts. Now run: tree.py save DIR")


def check(tree):
    import tomllib  # Python 3.11. Assembling works with older ones.

    changed = changes(tree, "refs/relay/upstream", "refs/relay/added")
    tests = set()
    for path in map(Path, changed):
        stem = re.sub(r"(\.test|\.d)?\.\w+$", "", path.name)
        for test in (tree / path.parent).glob(f"{stem}.*"):
            if TEST.search(test.name):
                tests.add(str(test.relative_to(tree)))
    node_tests = sorted(test for test in tests if test.endswith(".mjs"))
    vitest = sorted(tests - set(node_tests))
    server = [test for test in vitest if test.startswith("apps/server/")]
    clients = [test for test in vitest if test not in server]
    env = {**os.environ, "PATH": f"{tree / 'node_modules/.bin'}{os.pathsep}{os.environ['PATH']}"}

    def run(name, command, cwd=tree):
        with tempfile.TemporaryFile() as log:
            try:
                ok = not subprocess.run(command, cwd=cwd, env=env, stdout=log, stderr=log, timeout=1200).returncode
            except subprocess.TimeoutExpired:
                ok = False
            log.seek(0)
            output = log.read().decode(errors="replace")
        print(f"\n== {name}: {'passed' if ok else 'FAILED'}\n{output}", flush=True)
        return ok

    def hub(venv):
        python = f"{venv}/bin/python"
        dependencies = tomllib.loads((tree / HUB / "pyproject.toml").read_text())["project"]["dependencies"]
        return (run("Hub test environment", [sys.executable, "-m", "venv", venv])
                and run("Hub dependencies", [python, "-m", "pip", "install", "-q", *dependencies])
                and run("Hub tests", [python, "-B", "-m", "unittest"], tree / HUB))

    # The type check uses every core, so the timing-sensitive tests wait for it.
    results = {"type check": run("Type check", ["effect-tsgo", "vp", "check", "--no-fmt", "--no-lint"])}
    with tempfile.TemporaryDirectory() as temp, ThreadPoolExecutor() as pool:
        # Server test files run one at a time, so they get their own process.
        jobs = {
            "server tests": pool.submit(run, f"{len(server)} server test files", ["vp", "test", "run", *server]),
            "client tests": pool.submit(run, f"{len(clients)} other Vitest files", ["vp", "test", "run", *clients]),
            "node tests": pool.submit(run, f"{len(node_tests)} node:test files", ["node", "--test", *node_tests]),
            "hub tests": pool.submit(hub, temp),
        }
        results.update((name, job.result()) for name, job in jobs.items())
    print("\n" + "\n".join(f"{'passed' if ok else 'FAILED'}  {name}" for name, ok in results.items()))
    if not all(results.values()):
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("assemble", "save", "rebase", "check"):
        command = commands.add_parser(name)
        command.add_argument("dir", type=Path)
        if name == "assemble":
            command.add_argument("--no-tests", action="store_true", help="leave out Relay's tests, for packaging")
        if name == "save":
            command.add_argument("--into", choices=PATCHES, help="the patch that takes files no patch touches yet")
        if name == "rebase":
            command.add_argument("commit", help="upstream commit, tag or branch")
    args = parser.parse_args()
    tree = args.dir.resolve()
    if args.command == "assemble":
        return assemble(tree, not args.no_tests)
    if not (tree / ".git").is_dir() or not git(tree, "for-each-ref", "refs/relay/branded"):
        raise SystemExit(f"{tree} was not made by tree.py assemble.")
    if args.command == "save":
        save(tree, args.into)
    elif args.command == "rebase":
        rebase(tree, args.commit)
    else:
        check(tree)


if __name__ == "__main__":
    main()
