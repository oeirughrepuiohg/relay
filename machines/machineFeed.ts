import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type Machine = {
  id: string;
  name: string;
  hostname: string | null;
  dns: string | null;
  ssh: { host: string; username: string | null; port: number | null } | null;
  os: string | null;
  online: boolean | null;
  last_report: string | null;
  load: number | null;
  ram: number | null;
  available: number | null;
  disk: { mount: string; used: number; free: number } | null;
  alerts: { device: string; key: string; level: string; message: string; since: number }[];
};

const configPath = join(homedir(), ".config", "relay", "machines.json");
let pending: Promise<Machine[] | null | "offline"> | undefined;
let nextCheck = 0;

// The tray and any open windows share the same request. Only main reads the endpoint.
export function machineSnapshot() {
  if (pending && Date.now() < nextCheck) return pending;
  nextCheck = Date.now() + 30000;
  pending = (async () => {
    const config = await readFile(configPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (config === null) return null;
    const response = await fetch(new URL(JSON.parse(config).url), {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error("Machines unavailable");
    const machines = await response.json();
    if (
      !Array.isArray(machines) ||
      machines.some(
        (m) =>
          typeof m?.name !== "string" ||
          !Array.isArray(m.alerts) ||
          m.alerts.some((a: Machine["alerts"][number]) => typeof a?.message !== "string"),
      )
    )
      throw Error("Invalid machine report");
    return machines as Machine[];
  })().catch(() => "offline" as const);
  return pending;
}
