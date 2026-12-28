import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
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
  | { readonly supported: true; readonly command: string; readonly helper: Helper };

export type ComputerUseDeps = {
  readonly platform?: string;
  readonly server?: string;
  readonly launcher?: string;
  readonly executable?: string;
  readonly open?: (args: readonly string[]) => Promise<unknown>;
};

const PEEKABOO_ID = "boo.peekaboo.mac";

function run(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 15_000 }, (error, stdout) =>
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
}: ComputerUseDeps = {}) {
  const supported = platform === "darwin" && existsSync(server);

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
    const helper = JSON.parse(await run(launcher, ["--status"])) as Helper;
    return { supported: true, command: launcher, helper };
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
  };
}

const computerUse = makeComputerUse();

export const refreshComputerUse = () => void computerUse.refresh().catch(() => {});

export const computerUseAction = (action: string): Promise<ComputerUseStatus> =>
  action === "open" ? computerUse.openHelper() : computerUse.status();
