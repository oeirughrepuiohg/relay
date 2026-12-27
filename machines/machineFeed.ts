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

export type ThemeSyncRecord = {
  version: number;
  enabled: boolean;
  devices: Record<string, boolean>;
  config_revision?: number;
  self_device: string;
  known_devices: string[];
  revision: number;
  updated_at: string | null;
  updated_by: string | null;
  state: {
    theme: string;
    appearanceMode: "system" | "light" | "dark";
    themeHalves: { light?: string; dark?: string } | null;
    customThemes: Record<string, unknown>[];
  } | null;
};

export type ThemeSyncPullResult =
  | { status: "unconfigured" }
  | { status: "unsupported" }
  | { status: "offline" }
  | { status: "ok"; record: ThemeSyncRecord };

export type ThemeSyncPushResult =
  | { status: "unconfigured" }
  | { status: "unsupported" }
  | { status: "offline" }
  | { status: "conflict"; record: ThemeSyncRecord }
  | { status: "ok"; record: ThemeSyncRecord };

const MAX_THEME_PAYLOAD_BYTES = 2_500_000;
const configPath = join(homedir(), ".config", "relay", "machines.json");
let pending: Promise<Machine[] | null | "offline"> | undefined;
let nextCheck = 0;
let pendingThemePull: Promise<ThemeSyncPullResult> | undefined;

async function readMachinesConfig(): Promise<{ url: string; themeUrl?: string } | null> {
  const raw = await readFile(configPath, "utf8").catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as { url?: unknown; themeUrl?: unknown };
  if (typeof parsed?.url !== "string" || !parsed.url.trim()) {
    throw Error("Invalid machines config");
  }
  return {
    url: parsed.url,
    ...(typeof parsed.themeUrl === "string" && parsed.themeUrl.trim()
      ? { themeUrl: parsed.themeUrl }
      : {}),
  };
}

export function themeSyncUrlFromMachinesUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  const trimmedPath = url.pathname.replace(/\/+$/, "");
  url.pathname = trimmedPath.endsWith("/machines")
    ? `${trimmedPath.slice(0, -"/machines".length)}/theme`
    : `${trimmedPath}/theme`;
  url.search = "";
  url.hash = "";
  return url;
}

function resolveThemeSyncUrl(config: { url: string; themeUrl?: string }): URL {
  const url = config.themeUrl ? new URL(config.themeUrl) : themeSyncUrlFromMachinesUrl(config.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw Error("Unsupported theme sync protocol");
  }
  return url;
}

function isThemeSyncRecord(value: unknown): value is ThemeSyncRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") return false;
  if (typeof record.devices !== "object" || record.devices === null || Array.isArray(record.devices))
    return false;
  for (const flag of Object.values(record.devices as Record<string, unknown>)) {
    if (typeof flag !== "boolean") return false;
  }
  if (typeof record.self_device !== "string" || !record.self_device) return false;
  if (
    !Array.isArray(record.known_devices) ||
    record.known_devices.some((name) => typeof name !== "string")
  )
    return false;
  if (typeof record.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 0)
    return false;
  if (record.updated_at !== null && typeof record.updated_at !== "string") return false;
  if (record.updated_by !== null && typeof record.updated_by !== "string") return false;
  if (record.state === null) return true;
  if (typeof record.state !== "object" || Array.isArray(record.state)) return false;
  const state = record.state as Record<string, unknown>;
  if (typeof state.theme !== "string" || !state.theme) return false;
  if (state.appearanceMode !== "system" && state.appearanceMode !== "light" && state.appearanceMode !== "dark")
    return false;
  if (
    state.themeHalves !== null &&
    (typeof state.themeHalves !== "object" || Array.isArray(state.themeHalves))
  )
    return false;
  if (!Array.isArray(state.customThemes)) return false;
  return true;
}

// The tray and any open windows share the same request. Only main reads the endpoint.
export function machineSnapshot() {
  if (pending && Date.now() < nextCheck) return pending;
  nextCheck = Date.now() + 30000;
  pending = (async () => {
    const config = await readMachinesConfig();
    if (config === null) return null;
    const response = await fetch(new URL(config.url), {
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

export function themeSyncPull(): Promise<ThemeSyncPullResult> {
  if (pendingThemePull) return pendingThemePull;
  const request = (async (): Promise<ThemeSyncPullResult> => {
    const config = await readMachinesConfig();
    if (config === null) return { status: "unconfigured" };
    const response = await fetch(resolveThemeSyncUrl(config), {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404 || response.status === 405) return { status: "unsupported" };
    if (!response.ok) return { status: "offline" };
    const data: unknown = await response.json();
    if (!isThemeSyncRecord(data)) return { status: "offline" };
    return { status: "ok", record: data };
  })().catch((): ThemeSyncPullResult => ({ status: "offline" }));
  pendingThemePull = request.finally(() => {
    if (pendingThemePull === request) pendingThemePull = undefined;
  });
  return pendingThemePull;
}

export async function themeSyncPush(payload: string): Promise<ThemeSyncPushResult> {
  if (Buffer.byteLength(payload, "utf8") > MAX_THEME_PAYLOAD_BYTES) {
    return { status: "offline" };
  }
  try {
    const config = await readMachinesConfig();
    if (config === null) return { status: "unconfigured" };
    const response = await fetch(resolveThemeSyncUrl(config), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404 || response.status === 405) return { status: "unsupported" };
    if (response.status === 409) {
      const data: unknown = await response.json().catch(() => null);
      return isThemeSyncRecord(data) ? { status: "conflict", record: data } : { status: "offline" };
    }
    if (!response.ok) return { status: "offline" };
    const data: unknown = await response.json();
    if (!isThemeSyncRecord(data)) return { status: "offline" };
    return { status: "ok", record: data };
  } catch {
    return { status: "offline" };
  }
}
