import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { dirname, join } from "node:path";

/** Peekaboo, the app that sees and clicks, as `server.mjs --status` reports it. */
type Helper =
  | { readonly state: "missing"; readonly part: "command" | "app" }
  | { readonly state: "closed"; readonly app?: string }
  | { readonly state: "permissions"; readonly missing: readonly string[] }
  | { readonly state: "ready" };

export type ComputerUseStatus =
  | { readonly supported: false }
  /** `command` is what the MCP server entry runs. */
  | {
      readonly supported: true;
      readonly command: string;
      readonly helper: Helper;
      /** Absent unless Relay is installing Peekaboo, or the last try failed. */
      readonly install?: Install;
    };

type Install =
  | { readonly state: "running" }
  | { readonly state: "failed"; readonly message: string };

type Package = { readonly file: string; readonly sha256: string };

export type ComputerUseDeps = {
  readonly platform?: string;
  readonly server?: string;
  readonly launcher?: string;
  readonly executable?: string;
  readonly open?: (args: readonly string[]) => Promise<unknown>;
  readonly appFolders?: readonly string[];
  readonly packages?: { readonly app: Package; readonly command: Package };
  readonly download?: (file: string) => Promise<Uint8Array>;
};

const PEEKABOO_ID = "boo.peekaboo.mac";
const PEEKABOO_RELEASE = "https://github.com/openclaw/Peekaboo/releases/download/v4.11.1";
// Only these exact files are ever installed. Update the release and all three checksums together.
const PEEKABOO_PACKAGES = {
  app: {
    file: "Peekaboo-4.11.1.app.zip",
    sha256: "01bb2b6c7ecec784c146a7b832f24549235c6aa05397e1e24205b882add697ee",
  },
  command:
    process.arch === "arm64"
      ? {
          file: "peekaboo-macos-arm64.tar.gz",
          sha256: "9f85be8ec2129f6c9bb7d1f2cd54f3023c4b7489731ea0051bd3976263ff7fe4",
        }
      : {
          file: "peekaboo-macos-x86_64.tar.gz",
          sha256: "b3eb5a674ae5ff7922aadb2e12f2e6027f481c811a92e394a4e729799fbed966",
        },
};

async function downloadPeekaboo(file: string): Promise<Uint8Array> {
  const response = await fetch(`${PEEKABOO_RELEASE}/${file}`, {
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}

function run(file: string, args: readonly string[], timeout = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

const shellWord = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

export function makeComputerUse({
  platform = process.platform,
  server = join(process.resourcesPath ?? "", "computer-use", "server.mjs"),
  launcher = join(homedir(), "Library/Application Support/Relay/computer-use-server"),
  executable = process.execPath,
  open = (args) => run("/usr/bin/open", args),
  appFolders = ["/Applications", join(homedir(), "Applications")],
  packages = PEEKABOO_PACKAGES,
  download = downloadPeekaboo,
}: ComputerUseDeps = {}) {
  const supported = platform === "darwin" && existsSync(server);
  let install: Install | undefined;

  /**
   * Settings name this script rather than the app, so they still work after Relay is moved or
   * installed again somewhere else.
   */
  async function writeLauncher(): Promise<void> {
    const script = `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shellWord(executable)} ${shellWord(server)} "$@"\n`;
    if ((await readFile(launcher, "utf8").catch(() => undefined)) === script) return;
    await mkdir(dirname(launcher), { recursive: true });
    const next = `${launcher}.${process.pid}`;
    await writeFile(next, script, { mode: 0o755 });
    await chmod(next, 0o755);
    await rename(next, launcher);
  }

  async function status(): Promise<ComputerUseStatus> {
    if (!supported) return { supported: false };
    await writeLauncher();
    const helper = await readHelper();
    return { supported: true, command: launcher, helper, ...(install ? { install } : {}) };
  }

  const readHelper = async () => JSON.parse(await run(launcher, ["--status"])) as Helper;

  /** Unpacks beside the target, so it appears there complete or not at all. */
  async function unpack({ file, sha256 }: Package, folder: string, name: string): Promise<void> {
    const bytes = await download(file);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw new Error(`${file} is not the file Relay expected, so it was not installed.`);
    await mkdir(folder, { recursive: true });
    const temporary = await mkdtemp(join(folder, ".peekaboo-"));
    try {
      const archive = join(temporary, file);
      await writeFile(archive, bytes);
      const isZip = file.endsWith(".zip");
      const unpacked = join(temporary, isZip ? name : file.replace(/\.tar\.gz$/, ""));
      await (isZip
        ? run("/usr/bin/ditto", ["-x", "-k", archive, temporary], 120_000)
        : run("/usr/bin/tar", ["-xzf", archive, "-C", temporary], 120_000));
      await rename(unpacked, join(folder, name));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async function writableAppFolder(): Promise<string> {
    for (const folder of appFolders) {
      const writable = await access(folder, constants.W_OK).then(
        () => true,
        () => false,
      );
      if (writable) return folder;
    }
    // Someone who isn't an admin may not have their own Applications folder yet.
    return appFolders.at(-1)!;
  }

  /** Adds whichever part is missing, then opens Peekaboo so it can ask for its permissions. */
  async function installMissing(): Promise<void> {
    if (Number.parseInt(release(), 10) < 24) throw new Error("Peekaboo needs macOS 15 or later.");
    await writeLauncher();
    let helper = await readHelper();
    if (helper.state === "missing" && helper.part === "command") {
      // server.mjs looks here after the usual folders.
      await unpack(packages.command, dirname(launcher), "peekaboo");
      helper = await readHelper();
    }
    if (helper.state === "missing" && helper.part === "app") {
      const folder = await writableAppFolder();
      await unpack(packages.app, folder, "Peekaboo.app");
      await open([join(folder, "Peekaboo.app")]);
    } else if (helper.state === "closed") {
      await open(["-b", PEEKABOO_ID]);
    } else if (helper.state === "missing") {
      throw new Error("The peekaboo command could not be found after installing it.");
    }
  }

  return {
    status,
    /** At startup. Leaves nothing behind for someone who never looked at computer use. */
    async refresh(): Promise<void> {
      if (supported && existsSync(launcher)) await writeLauncher();
    },
    async openHelper(): Promise<ComputerUseStatus> {
      if (supported) await open(["-b", PEEKABOO_ID]);
      return status();
    },
    async installHelper(): Promise<ComputerUseStatus> {
      if (supported && install?.state !== "running") {
        install = { state: "running" };
        try {
          await installMissing();
          install = undefined;
        } catch (cause) {
          install = {
            state: "failed",
            message: cause instanceof Error ? cause.message : String(cause),
          };
        }
      }
      return status();
    },
  };
}

const computerUse = makeComputerUse();

export const refreshComputerUse = () => void computerUse.refresh().catch(() => {});

export const computerUseAction = (action: string): Promise<ComputerUseStatus> =>
  action === "open"
    ? computerUse.openHelper()
    : action === "install"
      ? computerUse.installHelper()
      : computerUse.status();
