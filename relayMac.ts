import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const root = join(homedir(), ".local/share/relay-updater");
const service = "io.github.oeirughrepuiohg.relay.update";

export function usesRelayInstaller() {
  return process.platform === "darwin" &&
    process.resourcesPath === "/Applications/Relay (Nightly).app/Contents/Resources" &&
    existsSync(join(root, "bridge-v1"));
}

export async function relayStatus() {
  try {
    return JSON.parse(await readFile(join(root, "status.json"), "utf8"));
  } catch {
    return null;
  }
}

export async function requestRelayUpdate(
  action: "stage" | "restart", version: string, signal?: AbortSignal,
  progress?: (percent: number) => void,
) {
  const id = randomUUID();
  const temp = join(root, id);
  const deadline = Date.now() + (action === "stage" ? 900000 : 40000);
  await writeFile(temp, JSON.stringify({ id, version, action, deadline }), { mode: 0o600 });
  await rename(temp, join(root, "request.json"));
  let nextWake = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const status = await relayStatus();
    if (status?.id === id && status.version === version) {
      if (status.state === "error") throw new Error("Relay installer failed. See ~/Library/Logs/relay-update.log");
      if (status.state === (action === "stage" ? "ready" : "restarting")) return;
    }
    if (status?.version === version && status.state === "downloading") progress?.(status.percent);
    if (Date.now() >= nextWake) {
      await promisify(execFile)("/bin/launchctl", ["kickstart", "gui/" + process.getuid!() + "/" + service], { timeout: 5000 });
      nextWake = Date.now() + 5000;
    }
    await delay(400, undefined, { signal });
  }
  throw new Error("Relay installer did not confirm the update in time");
}
