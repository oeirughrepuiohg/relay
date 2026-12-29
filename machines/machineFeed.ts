import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Machine = {
  id: string;
  name: string;
  hostname: string | null;
  dns: string | null;
  ssh: { host: string; username: string | null; port: number | null } | null;
  ips?: string[] | null;
  source?: "hub" | "tailscale";
  description?: string | null;
  tags?: string[] | null;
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

export type MachinesConfig = { url: string; themeUrl?: string };

export type NormalizedHubUrls = {
  baseUrl: string;
  machinesUrl: string;
  healthUrl: string;
  mcpUrl: string;
  dashboardUrl: string;
  host: string;
};

export type HubProbeResult =
  | ({
      ok: true;
      hubDevice: string | null;
      hubDns: string | null;
      selfDevice: string | null;
      machinesCount: number;
      alertsCount: number;
      themeSync: boolean | null;
      packageVersion?: string | null;
      installMode?: string | null;
      canSelfUpdate?: boolean;
      updating?: boolean;
    } & NormalizedHubUrls)
  | {
      ok: false;
      error: string;
      baseUrl?: string;
      machinesUrl?: string;
    };

export type DiscoveredHub = {
  name: string;
  host: string;
  baseUrl: string;
  machinesUrl: string;
  mcpUrl: string;
  dashboardUrl: string;
  hubDevice: string | null;
  machinesCount: number;
  alertsCount: number;
  themeSync: boolean | null;
};

type TailscalePeerStatus = {
  ID?: unknown;
  NodeID?: unknown;
  PublicKey?: unknown;
  HostName?: unknown;
  DNSName?: unknown;
  OS?: unknown;
  UserID?: unknown;
  TailscaleIPs?: unknown;
  Online?: unknown;
  LastSeen?: unknown;
  ShareeNode?: unknown;
  InNetworkMap?: unknown;
  Location?: unknown;
  Tags?: unknown;
};

type TailscaleUserProfile = {
  LoginName?: unknown;
};

type TailscaleStatusPayload = {
  BackendState?: unknown;
  Self?: TailscalePeerStatus | null;
  Peer?: Record<string, TailscalePeerStatus> | null;
  User?: Record<string, TailscaleUserProfile> | null;
};

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string }>;

export type MachineSnapshotDeps = {
  readConfig?: () => Promise<MachinesConfig | null>;
  fetchHub?: (config: MachinesConfig) => Promise<Machine[]>;
  discoverTailscale?: () => Promise<Machine[] | null>;
};

const MAX_THEME_PAYLOAD_BYTES = 2_500_000;
const TAILSCALE_TIMEOUT_MS = 4_000;
const TAILSCALE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const EXCLUDED_TAILSCALE_OS = new Set(["ios", "android", "tvos", "watchos"]);
const IGNORED_DEDUP_HOSTS = new Set(["localhost", "localhost.localdomain"]);
const TAILSCALE_CANDIDATES: readonly string[] =
  process.platform === "win32"
    ? [
        "tailscale",
        "C:\\Program Files\\Tailscale\\tailscale.exe",
        "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
      ]
    : [
        "tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/bin/tailscale",
      ];

const configPath = join(homedir(), ".config", "relay", "machines.json");
const DEFAULT_HUB_PORT = 8765;
let pending: Promise<Machine[] | null | "offline"> | undefined;
let nextCheck = 0;
let pendingThemePull: Promise<ThemeSyncPullResult> | undefined;
let cachedTailscaleBin: string | undefined;

export function invalidateMachineSnapshotCache(): void {
  pending = undefined;
  nextCheck = 0;
  pendingThemePull = undefined;
}

export function comparePackageVersions(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .trim()
      .replace(/^v/i, "")
      .split(/[.-]/)
      .map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va === vb) continue;
    if (typeof va === "number" && typeof vb === "number") return va - vb;
    return String(va).localeCompare(String(vb));
  }
  return 0;
}

export function isHubUpdateAvailable(input: {
  reachable: boolean;
  themeSync: boolean | null;
  serviceVersion: string | null;
  bundledVersion: string | null;
}): boolean {
  if (!input.reachable) return false;
  if (input.themeSync !== true) return true;
  if (!input.bundledVersion) return false;
  if (!input.serviceVersion) return true;
  return comparePackageVersions(input.bundledVersion, input.serviceVersion) > 0;
}

export function normalizeHubUrl(rawInput: string): NormalizedHubUrls {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Enter a hub hostname, IP address, or URL.");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Invalid hub URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Hub URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Hub URL must not include credentials.");
  }
  if (!parsed.hostname) {
    throw new Error("Hub URL is missing a hostname.");
  }
  const hasExplicitPort = parsed.port !== "";
  const cleanedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    !hasExplicitPort &&
    parsed.protocol === "http:" &&
    (cleanedPath === "" || cleanedPath === "/machines")
  ) {
    parsed.port = String(DEFAULT_HUB_PORT);
  }
  const basePath = cleanedPath.endsWith("/machines")
    ? cleanedPath.slice(0, -"/machines".length)
    : cleanedPath.endsWith("/health")
      ? cleanedPath.slice(0, -"/health".length)
      : cleanedPath.endsWith("/mcp")
        ? cleanedPath.slice(0, -"/mcp".length)
        : cleanedPath;
  const origin = `${parsed.protocol}//${parsed.host}`;
  const baseUrl = `${origin}${basePath}`;
  return {
    baseUrl,
    machinesUrl: `${baseUrl}/machines`,
    healthUrl: `${baseUrl}/health`,
    mcpUrl: `${baseUrl}/mcp`,
    dashboardUrl: `${baseUrl}/`,
    host: parsed.host,
  };
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    // Without a terminal, the Mac app's binary opens the app instead of running the command.
    const env = { ...process.env, TAILSCALE_BE_CLI: "1" };
    execFileCallback(file, [...args], { ...options, env, encoding: "utf8" }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: typeof stdout === "string" ? stdout : String(stdout) });
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimDns(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/\.+$/, "");
  return cleaned || null;
}

function formatRelativeAge(isoTimestamp: unknown, nowMs: number): string | null {
  if (typeof isoTimestamp !== "string" || !isoTimestamp.trim()) return null;
  const parsed = Date.parse(isoTimestamp);
  // Ignore invalid timestamps and Go's zero time ("0001-01-01T00:00:00Z").
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  const seconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (seconds < 120) return `${seconds}s ago`;
  if (seconds < 7200) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function resolveUserLogin(
  users: Record<string, TailscaleUserProfile> | null | undefined,
  userId: unknown,
): string | null {
  if (!users || (typeof userId !== "number" && typeof userId !== "string")) return null;
  const profile = users[String(userId)];
  if (!isRecord(profile) || typeof profile.LoginName !== "string") return null;
  const login = profile.LoginName.trim().toLowerCase();
  return login || null;
}

function shouldIncludeTailscaleNode(
  node: TailscalePeerStatus,
  isSelf: boolean,
  selfUserId: unknown,
  users: Record<string, TailscaleUserProfile> | null | undefined,
): boolean {
  const ips = stringList(node.TailscaleIPs);
  if (ips.length === 0) return false;
  if (node.ShareeNode === true) return false;
  if (node.InNetworkMap === false) return false;
  if (node.Location !== undefined && node.Location !== null) return false;

  const osLower = typeof node.OS === "string" ? node.OS.trim().toLowerCase() : "";
  if (osLower && EXCLUDED_TAILSCALE_OS.has(osLower)) return false;

  const dns = trimDns(node.DNSName)?.toLowerCase() ?? "";
  if (dns.endsWith(".mullvad.ts.net")) return false;

  const tags = stringList(node.Tags).map((tag) => tag.toLowerCase());
  if (tags.some((tag) => tag.includes("mullvad"))) return false;

  const login = resolveUserLogin(users, node.UserID);
  if (login === "mullvad") return false;

  if (
    !isSelf &&
    selfUserId !== undefined &&
    selfUserId !== null &&
    node.UserID !== undefined &&
    node.UserID !== null &&
    String(node.UserID) !== String(selfUserId)
  ) {
    // Allow tailnet-owned tagged servers (e.g. tag:server); exclude other users' untagged personal devices.
    const isTaggedServer = tags.length > 0 && (login === null || login === "tagged-devices");
    if (!isTaggedServer) return false;
  }

  return true;
}

function mapTailscaleNode(
  node: TailscalePeerStatus,
  isSelf: boolean,
  nowMs: number,
): Machine | null {
  const ips = stringList(node.TailscaleIPs);
  if (ips.length === 0) return null;

  const dns = trimDns(node.DNSName);
  const hostname = typeof node.HostName === "string" && node.HostName.trim() ? node.HostName.trim() : null;
  const ipv4 = ips.find((ip) => isIP(ip) === 4) ?? null;
  const shortDns = dns ? dns.split(".")[0] || null : null;
  const rawId =
    (typeof node.ID === "string" && node.ID.trim()) ||
    (typeof node.NodeID === "string" && node.NodeID.trim()) ||
    (typeof node.PublicKey === "string" && node.PublicKey.trim()) ||
    dns ||
    hostname ||
    ipv4 ||
    ips[0];
  if (!rawId) return null;

  const name = shortDns || hostname || ipv4 || rawId;
  const sshHost = dns || ipv4 || ips[0] || null;
  const os = typeof node.OS === "string" && node.OS.trim() ? node.OS.trim() : null;
  const online = isSelf ? true : typeof node.Online === "boolean" ? node.Online : null;
  const last_report = online === false ? formatRelativeAge(node.LastSeen, nowMs) : null;

  return {
    id: rawId,
    name,
    hostname,
    dns,
    ssh: sshHost ? { host: sshHost, username: null, port: null } : null,
    ips,
    source: "tailscale",
    os,
    online,
    last_report,
    load: null,
    ram: null,
    available: null,
    disk: null,
    alerts: [],
  };
}

export function parseTailscaleStatus(raw: unknown, nowMs = Date.now()): Machine[] | null {
  if (!isRecord(raw)) return null;
  const payload = raw as TailscaleStatusPayload;
  if (payload.BackendState !== "Running") return null;
  if (!isRecord(payload.Self)) return null;

  const selfNode = payload.Self;
  const selfUserId = selfNode.UserID;
  const users = isRecord(payload.User) ? (payload.User as Record<string, TailscaleUserProfile>) : null;
  const seenIds = new Set<string>();
  const entries: Array<{ machine: Machine; isSelf: boolean }> = [];

  const addNode = (node: TailscalePeerStatus, isSelf: boolean) => {
    if (!shouldIncludeTailscaleNode(node, isSelf, selfUserId, users)) return;
    const machine = mapTailscaleNode(node, isSelf, nowMs);
    if (!machine || seenIds.has(machine.id)) return;
    seenIds.add(machine.id);
    entries.push({ machine, isSelf });
  };

  addNode(selfNode, true);
  if (isRecord(payload.Peer)) {
    for (const peer of Object.values(payload.Peer)) {
      if (isRecord(peer)) addNode(peer, false);
    }
  }

  if (entries.length === 0) return null;

  entries.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    const aOnline = a.machine.online === true ? 1 : 0;
    const bOnline = b.machine.online === true ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    return a.machine.name.localeCompare(b.machine.name, undefined, { sensitivity: "base" });
  });

  return entries.map((entry) => entry.machine);
}

function addDedupKey(target: Set<string>, raw: string | null | undefined) {
  if (!raw) return;
  const cleaned = raw.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!cleaned || IGNORED_DEDUP_HOSTS.has(cleaned)) return;
  target.add(cleaned);
  // Split domain labels for hostnames/FQDNs, never for IPv4/IPv6 literals.
  if (isIP(cleaned) === 0 && cleaned.includes(".")) {
    const short = cleaned.split(".")[0];
    if (short && !IGNORED_DEDUP_HOSTS.has(short)) {
      target.add(short);
    }
  }
}

function machineDedupKeys(machine: Machine): Set<string> {
  const keys = new Set<string>();
  addDedupKey(keys, machine.name);
  addDedupKey(keys, machine.hostname);
  addDedupKey(keys, machine.dns);
  addDedupKey(keys, machine.ssh?.host);
  for (const ip of machine.ips ?? []) {
    addDedupKey(keys, ip);
  }
  return keys;
}

export function mergeMachines(
  hubMachines: readonly Machine[],
  tailscaleMachines: readonly Machine[] | null,
): Machine[] {
  if (!tailscaleMachines || tailscaleMachines.length === 0) {
    return [...hubMachines];
  }
  const hubKeys = new Set<string>();
  for (const machine of hubMachines) {
    for (const key of machineDedupKeys(machine)) {
      hubKeys.add(key);
    }
  }
  const extras = tailscaleMachines.filter((candidate) => {
    for (const key of machineDedupKeys(candidate)) {
      if (hubKeys.has(key)) return false;
    }
    return true;
  });
  return [...hubMachines, ...extras];
}

export async function discoverTailscaleMachines(
  execRunner: ExecFileRunner = defaultExecFile,
  candidates: readonly string[] = TAILSCALE_CANDIDATES,
  nowMs = Date.now(),
): Promise<Machine[] | null> {
  const ordered =
    cachedTailscaleBin && candidates.includes(cachedTailscaleBin)
      ? [cachedTailscaleBin, ...candidates.filter((bin) => bin !== cachedTailscaleBin)]
      : candidates;

  for (const bin of ordered) {
    try {
      const { stdout } = await execRunner(bin, ["status", "--json"], {
        timeout: TAILSCALE_TIMEOUT_MS,
        maxBuffer: TAILSCALE_MAX_BUFFER_BYTES,
        windowsHide: true,
      });
      const parsed: unknown = JSON.parse(stdout);
      if (isRecord(parsed)) {
        if (candidates === TAILSCALE_CANDIDATES) {
          cachedTailscaleBin = bin;
        }
        return parseTailscaleStatus(parsed, nowMs);
      }
    } catch {
      if (cachedTailscaleBin === bin && candidates === TAILSCALE_CANDIDATES) {
        cachedTailscaleBin = undefined;
      }
    }
  }
  return null;
}

export async function readMachinesConfig(path = configPath): Promise<MachinesConfig | null> {
  const raw = await readFile(path, "utf8").catch((error) => {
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

export async function writeMachinesConfig(rawUrl: string, path = configPath): Promise<NormalizedHubUrls> {
  const normalized = normalizeHubUrl(rawUrl);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ url: normalized.machinesUrl }, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  if (path === configPath) {
    invalidateMachineSnapshotCache();
  }
  return normalized;
}

export async function clearMachinesConfig(path = configPath): Promise<void> {
  await rm(path, { force: true });
  if (path === configPath) {
    invalidateMachineSnapshotCache();
  }
}

export async function probeHub(
  rawUrl: string,
  timeoutMs = 4000,
  fetchFn: typeof fetch = fetch,
): Promise<HubProbeResult> {
  let urls: NormalizedHubUrls;
  try {
    urls = normalizeHubUrl(rawUrl);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid hub URL." };
  }

  try {
    const healthResp = await fetchFn(urls.healthUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (healthResp.status === 403) {
      return {
        ok: false,
        error: "Hub rejected this device (not signed into the hub owner's Tailscale account).",
        baseUrl: urls.baseUrl,
        machinesUrl: urls.machinesUrl,
      };
    }
    if (healthResp.ok) {
      const payload: unknown = await healthResp.json().catch(() => null);
      if (isRecord(payload) && payload.ok === true && payload.service === "relay-machines") {
        return {
          ok: true,
          ...urls,
          hubDevice: typeof payload.hub_device === "string" ? payload.hub_device : null,
          hubDns: typeof payload.hub_dns === "string" ? payload.hub_dns : null,
          selfDevice: typeof payload.self_device === "string" ? payload.self_device : null,
          machinesCount: typeof payload.machines_count === "number" ? payload.machines_count : 0,
          alertsCount: typeof payload.alerts_count === "number" ? payload.alerts_count : 0,
          themeSync: typeof payload.theme_sync === "boolean" ? payload.theme_sync : true,
          packageVersion:
            typeof payload.package_version === "string" && payload.package_version.trim()
              ? payload.package_version.trim()
              : null,
          installMode: typeof payload.install_mode === "string" ? payload.install_mode : null,
          canSelfUpdate: payload.can_self_update === true,
          updating: payload.updating === true,
        };
      }
    }
    if (healthResp.status !== 404 && healthResp.status !== 405 && !healthResp.ok) {
      return {
        ok: false,
        error: `Hub returned HTTP ${healthResp.status}.`,
        baseUrl: urls.baseUrl,
        machinesUrl: urls.machinesUrl,
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Could not reach hub at ${urls.baseUrl} (${message}).`,
      baseUrl: urls.baseUrl,
      machinesUrl: urls.machinesUrl,
    };
  }

  // Fallback for older hub deployments that only expose /machines (no /health yet).
  try {
    const machinesResp = await fetchFn(urls.machinesUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (machinesResp.status === 403) {
      return {
        ok: false,
        error: "Hub rejected this device (not signed into the hub owner's Tailscale account).",
        baseUrl: urls.baseUrl,
        machinesUrl: urls.machinesUrl,
      };
    }
    if (!machinesResp.ok) {
      return {
        ok: false,
        error: `Hub returned HTTP ${machinesResp.status}.`,
        baseUrl: urls.baseUrl,
        machinesUrl: urls.machinesUrl,
      };
    }
    const list: unknown = await machinesResp.json();
    if (!Array.isArray(list) || list.some((m) => !isRecord(m) || typeof m.name !== "string" || !Array.isArray(m.alerts))) {
      return {
        ok: false,
        error: "Address responded, but it does not look like a Relay Machines hub.",
        baseUrl: urls.baseUrl,
        machinesUrl: urls.machinesUrl,
      };
    }
    const alertsCount = list.reduce(
      (sum, item) => sum + (Array.isArray((item as { alerts?: unknown[] }).alerts) ? (item as { alerts: unknown[] }).alerts.length : 0),
      0,
    );
    return {
      ok: true,
      ...urls,
      hubDevice: null,
      hubDns: null,
      selfDevice: null,
      machinesCount: list.length,
      alertsCount,
      themeSync: null,
      packageVersion: null,
      installMode: null,
      canSelfUpdate: false,
      updating: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Could not reach hub at ${urls.baseUrl} (${message}).`,
      baseUrl: urls.baseUrl,
      machinesUrl: urls.machinesUrl,
    };
  }
}

export async function scanTailnetForHubs(
  deps: {
    discoverTailscale?: () => Promise<Machine[] | null>;
    probe?: (url: string, timeoutMs?: number) => Promise<HubProbeResult>;
    port?: number;
  } = {},
): Promise<DiscoveredHub[]> {
  const discover = deps.discoverTailscale ?? (() => discoverTailscaleMachines());
  const probe = deps.probe ?? ((url, timeoutMs) => probeHub(url, timeoutMs));
  const port = deps.port ?? DEFAULT_HUB_PORT;
  const peers = await discover().catch(() => null);
  if (!peers || peers.length === 0) return [];

  const online = peers.filter((machine) => machine.online === true);
  const results = await Promise.all(
    online.map(async (machine): Promise<DiscoveredHub | null> => {
      const targetHost =
        machine.dns ||
        machine.ips?.find((ip) => isIP(ip) === 4) ||
        machine.ssh?.host;
      if (!targetHost) return null;
      const hostExpr = targetHost.includes(":") && !targetHost.startsWith("[") ? `[${targetHost}]` : targetHost;
      const res = await probe(`http://${hostExpr}:${port}`, 2000);
      if (!res.ok) return null;
      return {
        name: res.hubDevice || machine.name,
        host: targetHost,
        baseUrl: res.baseUrl,
        machinesUrl: res.machinesUrl,
        mcpUrl: res.mcpUrl,
        dashboardUrl: res.dashboardUrl,
        hubDevice: res.hubDevice,
        machinesCount: res.machinesCount,
        alertsCount: res.alertsCount,
        themeSync: res.themeSync,
      };
    }),
  );

  const seen = new Set<string>();
  const found: DiscoveredHub[] = [];
  for (const item of results) {
    if (!item || seen.has(item.baseUrl)) continue;
    seen.add(item.baseUrl);
    found.push(item);
  }
  return found;
}

async function fetchHubMachines(config: MachinesConfig): Promise<Machine[]> {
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
  ) {
    throw Error("Invalid machine report");
  }
  return (machines as Machine[]).map((machine) => ({ ...machine, source: "hub" as const }));
}

export async function resolveMachineSnapshot(
  deps: MachineSnapshotDeps = {},
): Promise<Machine[] | null | "offline"> {
  const readConfig = deps.readConfig ?? readMachinesConfig;
  const fetchHub = deps.fetchHub ?? fetchHubMachines;
  const discoverTailscale = deps.discoverTailscale ?? (() => discoverTailscaleMachines());

  let config: MachinesConfig | null;
  try {
    config = await readConfig();
  } catch {
    const fallback = await discoverTailscale().catch(() => null);
    return fallback && fallback.length > 0 ? fallback : "offline";
  }

  if (config === null) {
    const tailscale = await discoverTailscale().catch(() => null);
    return tailscale && tailscale.length > 0 ? tailscale : null;
  }

  const [hubResult, tailscaleResult] = await Promise.allSettled([
    fetchHub(config),
    discoverTailscale(),
  ]);
  const tailscale = tailscaleResult.status === "fulfilled" ? tailscaleResult.value : null;
  if (hubResult.status === "fulfilled") {
    return mergeMachines(hubResult.value, tailscale);
  }
  return tailscale && tailscale.length > 0 ? tailscale : "offline";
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

function resolveThemeSyncUrl(config: MachinesConfig): URL {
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
  pending = resolveMachineSnapshot();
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
