import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  clearMachinesConfig,
  discoverTailscaleMachines,
  invalidateMachineSnapshotCache,
  isHubUpdateAvailable,
  normalizeHubUrl,
  probeHub,
  readMachinesConfig,
  scanTailnetForHubs,
  writeMachinesConfig,
  type DiscoveredHub,
  type HubProbeResult,
} from "./machineFeed.ts";

const BUNDLED_HUB_FALLBACK_VERSION = "0.3.0";

const REPO_HUB_SPEC =
  "git+https://github.com/oeirughrepuiohg/relay.git#subdirectory=machines/service";

const MAC_HUB_LABEL = "io.github.oeirughrepuiohg.relay.hub";
const MAC_REPORTER_LABEL = "io.github.oeirughrepuiohg.relay.reporter";
const MAC_REPORTER_FULL_LABEL = "io.github.oeirughrepuiohg.relay.reporter-full";
const LINUX_HUB_UNIT = "relay-machines-hub.service";
const LINUX_REPORTER_UNIT = "relay-machines-reporter";
const LINUX_REPORTER_FULL_UNIT = "relay-machines-reporter-full";
const WIN_HUB_TASK = "RelayMachinesHub";
const WIN_REPORTER_TASK = "RelayMachinesReporter";
const WIN_REPORTER_FULL_TASK = "RelayMachinesReporterFull";

export type LocalHubStatus = {
  platform: NodeJS.Platform;
  installed: boolean;
  running: boolean;
  healthy: boolean;
  host: string | null;
  port: number;
  url: string | null;
  machinesUrl: string | null;
  mcpUrl: string | null;
  dataDir: string;
  logPath: string;
  reporterInstalled: boolean;
  tailscaleAvailable: boolean;
  tailscaleIp: string | null;
  tailscaleName: string | null;
  tailscaleDns: string | null;
  uvAvailable: boolean;
  pythonAvailable: boolean;
  pythonVersion: string | null;
  canInstall: boolean;
  bundledSource: boolean;
};

export type HubStatusPayload = {
  configured: boolean;
  configUrl: string | null;
  baseUrl: string | null;
  dashboardUrl: string | null;
  mcpUrl: string | null;
  host: string | null;
  reachable: boolean;
  error: string | null;
  hubDevice: string | null;
  selfDevice: string | null;
  machinesCount: number | null;
  alertsCount: number | null;
  themeSync: boolean | null;
  serviceVersion: string | null;
  bundledVersion: string | null;
  updateAvailable: boolean;
  canSelfUpdate: boolean;
  installMode: string | null;
  isHostedHere: boolean;
  localHub: LocalHubStatus;
};

export type HubActionResult =
  | { ok: true; status: HubStatusPayload; message?: string }
  | { ok: false; error: string; status?: HubStatusPayload };

function execFileAsync(
  file: string,
  args: readonly string[],
  timeout = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileCallback(
      file,
      [...args],
      { timeout, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message).trim();
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

export function defaultHubDataDir(): string {
  if (process.env.RELAY_MACHINES_DATA_DIR?.trim()) {
    return process.env.RELAY_MACHINES_DATA_DIR.trim();
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(base, "relay-machines");
  }
  if (process.env.XDG_DATA_HOME?.trim()) {
    return join(process.env.XDG_DATA_HOME.trim(), "relay-machines");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "relay-machines");
  }
  return join(homedir(), ".local", "share", "relay-machines");
}

function venvPythonPath(dataDir: string): string {
  return process.platform === "win32"
    ? join(dataDir, "venv", "Scripts", "python.exe")
    : join(dataDir, "venv", "bin", "python");
}

function hubServiceFilePath(dataDir: string): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "LaunchAgents", `${MAC_HUB_LABEL}.plist`);
  }
  if (process.platform === "win32") {
    return join(dataDir, "run-hub.cmd");
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "systemd", "user", LINUX_HUB_UNIT);
}

function reporterMarkerPath(dataDir: string): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "LaunchAgents", `${MAC_REPORTER_LABEL}.plist`);
  }
  if (process.platform === "win32") {
    return join(dataDir, "report.py");
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "systemd", "user", `${LINUX_REPORTER_UNIT}.timer`);
}

function resolveBundledHubSource(): string | null {
  const candidates: string[] = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "relay-hub"));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "pyproject.toml"))) {
      return dir;
    }
  }
  return null;
}

async function readBundledHubVersion(): Promise<string> {
  const dir = resolveBundledHubSource();
  if (!dir) return BUNDLED_HUB_FALLBACK_VERSION;
  try {
    const raw = await readFile(join(dir, "pyproject.toml"), "utf8");
    const match = /^version\s*=\s*"([^"]+)"/m.exec(raw);
    if (match?.[1]) return match[1].trim();
  } catch {
    // Fall back to known version compiled with this build.
  }
  return BUNDLED_HUB_FALLBACK_VERSION;
}

async function findUvBinary(): Promise<string | null> {
  const home = homedir();
  const candidates =
    process.platform === "win32"
      ? [
          "uv",
          join(home, ".local", "bin", "uv.exe"),
          join(home, ".cargo", "bin", "uv.exe"),
          ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "uv", "uv.exe")] : []),
        ]
      : [
          "uv",
          join(home, ".local", "bin", "uv"),
          "/opt/homebrew/bin/uv",
          "/usr/local/bin/uv",
          "/usr/bin/uv",
          join(home, ".cargo", "bin", "uv"),
        ];
  for (const bin of candidates) {
    if (bin.includes("/") || bin.includes("\\")) {
      if (!existsSync(bin)) continue;
    }
    try {
      await execFileAsync(bin, ["--version"], 4_000);
      return bin;
    } catch {
      continue;
    }
  }
  return null;
}

async function findSystemPython(
  minMinor: number,
): Promise<{ bin: string; prefixArgs: string[]; version: string } | null> {
  const candidates: Array<{ bin: string; prefixArgs: string[] }> =
    process.platform === "win32"
      ? [
          { bin: "py", prefixArgs: ["-3"] },
          { bin: "python", prefixArgs: [] },
          { bin: "python3", prefixArgs: [] },
        ]
      : [
          { bin: "python3", prefixArgs: [] },
          { bin: "/opt/homebrew/bin/python3", prefixArgs: [] },
          { bin: "/usr/local/bin/python3", prefixArgs: [] },
          { bin: "/usr/bin/python3", prefixArgs: [] },
          { bin: "python", prefixArgs: [] },
        ];

  for (const cand of candidates) {
    if ((cand.bin.includes("/") || cand.bin.includes("\\")) && !existsSync(cand.bin)) {
      continue;
    }
    try {
      const { stdout } = await execFileAsync(
        cand.bin,
        [...cand.prefixArgs, "-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')"],
        4_000,
      );
      const ver = stdout.trim();
      const [maj, min] = ver.split(".").map((n) => Number.parseInt(n, 10));
      if (maj === 3 && min !== undefined && Number.isFinite(min) && min >= minMinor) {
        return { ...cand, version: ver };
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function readSelfTailscaleNode(): Promise<{
  available: boolean;
  ip: string | null;
  name: string | null;
  dns: string | null;
}> {
  const machines = await discoverTailscaleMachines().catch(() => null);
  const self = machines?.[0] ?? null;
  if (!self) {
    return { available: false, ip: null, name: null, dns: null };
  }
  const ipv4 = self.ips?.find((ip) => !ip.includes(":")) ?? self.ips?.[0] ?? null;
  return {
    available: true,
    ip: ipv4,
    name: self.name,
    dns: self.dns,
  };
}

async function queryLocalHubCliStatus(
  dataDir: string,
): Promise<Record<string, unknown> | null> {
  const venvPy = venvPythonPath(dataDir);
  if (!existsSync(venvPy)) return null;
  try {
    const { stdout } = await execFileAsync(
      venvPy,
      ["-m", "relay_machines", "status", "--data-dir", dataDir, "--json"],
      8_000,
    );
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function isReporterInstalledLocal(dataDir: string): Promise<boolean> {
  const marker = reporterMarkerPath(dataDir);
  if (!existsSync(marker)) return false;
  if (process.platform === "win32") {
    try {
      await execFileAsync("schtasks", ["/Query", "/TN", WIN_REPORTER_TASK], 4_000);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

function hostMatchesSelf(
  configuredHost: string | null,
  self: { ip: string | null; name: string | null; dns: string | null },
): boolean {
  if (!configuredHost) return false;
  const hostname = configuredHost
    .replace(/^\[|\]$/g, "")
    .split(":")[0]
    ?.trim()
    .toLowerCase();
  if (!hostname) return false;
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1") return true;
  if (self.ip && hostname === self.ip.toLowerCase()) return true;
  if (self.name && hostname === self.name.toLowerCase()) return true;
  if (self.dns && hostname === self.dns.toLowerCase()) return true;
  if (self.dns && hostname === self.dns.split(".")[0]?.toLowerCase()) return true;
  return false;
}

export async function getHubStatus(): Promise<HubStatusPayload> {
  const dataDir = defaultHubDataDir();
  const bundledSource = resolveBundledHubSource() !== null;

  const [config, cliStatus, selfTs, uvBin, py10, reporterFlag, bundledVersion] = await Promise.all([
    readMachinesConfig().catch(() => null),
    queryLocalHubCliStatus(dataDir),
    readSelfTailscaleNode(),
    findUvBinary(),
    findSystemPython(10),
    isReporterInstalledLocal(dataDir),
    readBundledHubVersion(),
  ]);

  let probe: HubProbeResult | null = null;
  let normalizedConfig: ReturnType<typeof normalizeHubUrl> | null = null;
  if (config?.url) {
    try {
      normalizedConfig = normalizeHubUrl(config.url);
    } catch {
      normalizedConfig = null;
    }
    probe = await probeHub(config.url, 4000);
  }

  const cliTs =
    cliStatus && typeof cliStatus.tailscale === "object" && cliStatus.tailscale !== null
      ? (cliStatus.tailscale as Record<string, unknown>)
      : null;

  const tsAvailable = Boolean(cliTs?.available ?? selfTs.available);
  const tsIp = (typeof cliTs?.ip === "string" ? cliTs.ip : null) ?? selfTs.ip;
  const tsName = (typeof cliTs?.name === "string" ? cliTs.name : null) ?? selfTs.name;
  const tsDns = (typeof cliTs?.dns_name === "string" ? cliTs.dns_name : null) ?? selfTs.dns;

  const installed =
    typeof cliStatus?.installed === "boolean"
      ? cliStatus.installed
      : existsSync(hubServiceFilePath(dataDir));
  const running = typeof cliStatus?.running === "boolean" ? cliStatus.running : false;
  const healthy = typeof cliStatus?.healthy === "boolean" ? cliStatus.healthy : false;
  const port = typeof cliStatus?.port === "number" ? cliStatus.port : 8765;
  const localUrl =
    (typeof cliStatus?.url === "string" ? cliStatus.url : null) ??
    (tsDns || tsName || tsIp ? `http://${tsDns || tsName || tsIp}:${port}` : null);

  const localHub: LocalHubStatus = {
    platform: process.platform,
    installed,
    running,
    healthy,
    host: (typeof cliStatus?.host === "string" ? cliStatus.host : null) ?? tsIp,
    port,
    url: localUrl,
    machinesUrl: localUrl ? `${localUrl}/machines` : null,
    mcpUrl: localUrl ? `${localUrl}/mcp` : null,
    dataDir,
    logPath:
      typeof cliStatus?.log_path === "string"
        ? cliStatus.log_path
        : join(dataDir, "logs", "hub.log"),
    reporterInstalled:
      typeof cliStatus?.reporter_installed === "boolean"
        ? cliStatus.reporter_installed
        : reporterFlag,
    tailscaleAvailable: tsAvailable,
    tailscaleIp: tsIp,
    tailscaleName: tsName,
    tailscaleDns: tsDns,
    uvAvailable: uvBin !== null,
    pythonAvailable: py10 !== null,
    pythonVersion: py10?.version ?? null,
    canInstall: tsAvailable && (uvBin !== null || py10 !== null),
    bundledSource,
  };

  const baseUrl = probe?.ok
    ? probe.baseUrl
    : normalizedConfig?.baseUrl ?? null;
  const host = probe?.ok ? probe.host : normalizedConfig?.host ?? null;

  const isHostedHere =
    installed ||
    hostMatchesSelf(host, { ip: tsIp, name: tsName, dns: tsDns });
  const serviceVersion = probe?.ok ? (probe.packageVersion ?? null) : null;
  const themeSync = probe?.ok ? probe.themeSync : null;
  const reachable = probe?.ok === true;
  const canSelfUpdate = isHostedHere
    ? installed && existsSync(venvPythonPath(dataDir))
    : Boolean(probe?.ok && probe.canSelfUpdate === true);

  return {
    configured: config !== null,
    configUrl: config?.url ?? null,
    baseUrl,
    dashboardUrl: baseUrl ? `${baseUrl}/` : null,
    mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
    host,
    reachable,
    error: probe && !probe.ok ? probe.error : null,
    hubDevice: probe?.ok ? probe.hubDevice : null,
    selfDevice: probe?.ok ? probe.selfDevice : null,
    machinesCount: probe?.ok ? probe.machinesCount : null,
    alertsCount: probe?.ok ? probe.alertsCount : null,
    themeSync,
    serviceVersion,
    bundledVersion,
    updateAvailable: isHubUpdateAvailable({
      reachable,
      themeSync,
      serviceVersion,
      bundledVersion,
    }),
    canSelfUpdate,
    installMode: probe?.ok ? (probe.installMode ?? null) : null,
    isHostedHere,
    localHub,
  };
}

export async function scanHubs(): Promise<DiscoveredHub[]> {
  return scanTailnetForHubs();
}

export async function connectHub(rawUrl: string): Promise<HubActionResult> {
  const probe = await probeHub(rawUrl, 5000);
  if (!probe.ok) {
    return { ok: false, error: probe.error };
  }
  await writeMachinesConfig(probe.machinesUrl);
  const status = await getHubStatus();
  return { ok: true, status, message: `Connected to hub at ${probe.baseUrl}.` };
}

export async function disconnectHub(): Promise<HubActionResult> {
  await clearMachinesConfig();
  const status = await getHubStatus();
  return { ok: true, status, message: "Disconnected from hub." };
}

export async function setupLocalHub(options: {
  port?: number;
  ntfyUrl?: string;
} = {}): Promise<HubActionResult> {
  const dataDir = defaultHubDataDir();
  const port = options.port && Number.isInteger(options.port) && options.port > 0 && options.port <= 65535
    ? options.port
    : 8765;

  const selfTs = await readSelfTailscaleNode();
  if (!selfTs.available || !selfTs.ip) {
    return {
      ok: false,
      error: "Tailscale must be running on this device before starting a hub.",
    };
  }

  const uvBin = await findUvBinary();
  const py10 = uvBin ? null : await findSystemPython(10);
  if (!uvBin && !py10) {
    return {
      ok: false,
      error: "Install uv (https://docs.astral.sh/uv) or Python 3.10+ to host the hub on this device.",
    };
  }

  const venvDir = join(dataDir, "venv");
  const venvPy = venvPythonPath(dataDir);
  const source = resolveBundledHubSource() ?? REPO_HUB_SPEC;

  try {
    await mkdir(dataDir, { recursive: true });
    if (uvBin) {
      if (!existsSync(venvPy)) {
        await execFileAsync(uvBin, ["venv", venvDir, "--python", ">=3.10"], 120_000);
      }
      await execFileAsync(
        uvBin,
        ["pip", "install", "--python", venvPy, "--upgrade", source],
        300_000,
      );
    } else if (py10) {
      if (!existsSync(venvPy)) {
        await execFileAsync(py10.bin, [...py10.prefixArgs, "-m", "venv", venvDir], 120_000);
      }
      await execFileAsync(venvPy, ["-m", "pip", "install", "--upgrade", source], 300_000);
    }

    const installArgs = [
      "-m",
      "relay_machines",
      "install",
      "--port",
      String(port),
      "--data-dir",
      dataDir,
      "--json",
    ];
    if (options.ntfyUrl?.trim()) {
      installArgs.push("--ntfy-url", options.ntfyUrl.trim());
    }
    const { stdout } = await execFileAsync(venvPy, installArgs, 60_000);
    const parsed = JSON.parse(stdout) as { url?: string; machines_url?: string };
    const targetUrl =
      parsed.machines_url ||
      parsed.url ||
      `http://${selfTs.dns || selfTs.name || selfTs.ip}:${port}/machines`;

    await writeMachinesConfig(targetUrl);
    const status = await getHubStatus();
    if (!status.reachable) {
      return {
        ok: false,
        error: `Hub service was installed but did not respond yet. Check logs at ${status.localHub.logPath}.`,
        status,
      };
    }
    return {
      ok: true,
      status,
      message: `Hub is running on this device at ${status.baseUrl}.`,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function controlLocalHub(
  action: "start" | "stop" | "uninstall",
): Promise<HubActionResult> {
  const dataDir = defaultHubDataDir();
  const venvPy = venvPythonPath(dataDir);
  if (!existsSync(venvPy)) {
    return { ok: false, error: "Hub is not installed on this device." };
  }
  const before = await getHubStatus();
  try {
    await execFileAsync(
      venvPy,
      ["-m", "relay_machines", action, "--data-dir", dataDir, "--json"],
      30_000,
    );
    if (action === "uninstall" && before.isHostedHere) {
      await clearMachinesConfig();
    } else {
      invalidateMachineSnapshotCache();
    }
    const status = await getHubStatus();
    return { ok: true, status };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function waitForHubRestart(url: string, timeoutMs = 25_000): Promise<HubProbeResult | null> {
  const deadline = Date.now() + timeoutMs;
  // Give the old process a brief beat to exit before polling for the restarted hub.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  while (Date.now() < deadline) {
    const probed = await probeHub(url, 2_500);
    if (probed.ok) return probed;
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return null;
}

export async function updateHub(options: {
  targetRef?: string | null;
} = {}): Promise<HubActionResult> {
  const current = await getHubStatus();
  if (!current.configured && !current.localHub.installed) {
    return { ok: false, error: "No Machines hub is configured." };
  }

  // Local hub: upgrade directly from the bundled hub source (or repo) and restart the local service.
  if (current.isHostedHere && current.localHub.installed) {
    const dataDir = current.localHub.dataDir;
    const venvPy = venvPythonPath(dataDir);
    if (!existsSync(venvPy)) {
      return { ok: false, error: "Local hub environment is missing. Reinstall from Manage hub." };
    }
    const uvBin = await findUvBinary();
    const source = resolveBundledHubSource() ?? REPO_HUB_SPEC;
    try {
      if (uvBin) {
        await execFileAsync(
          uvBin,
          [
            "pip",
            "install",
            "--python",
            venvPy,
            "--upgrade",
            "--reinstall-package",
            "relay-machines",
            source,
          ],
          300_000,
        );
      } else {
        await execFileAsync(venvPy, ["-m", "pip", "install", "--upgrade", source], 300_000);
        await execFileAsync(
          venvPy,
          ["-m", "pip", "install", "--no-deps", "--force-reinstall", source],
          300_000,
        );
      }
      await execFileAsync(
        venvPy,
        ["-m", "relay_machines", "stop", "--data-dir", dataDir, "--json"],
        30_000,
      ).catch(() => undefined);
      await execFileAsync(
        venvPy,
        ["-m", "relay_machines", "start", "--data-dir", dataDir, "--json"],
        30_000,
      );
      if (current.localHub.reporterInstalled && current.baseUrl) {
        await execFileAsync(
          venvPy,
          ["-m", "relay_machines", "install-reporter", "--hub", current.baseUrl, "--data-dir", dataDir, "--json"],
          45_000,
        ).catch(() => undefined);
      }
      invalidateMachineSnapshotCache();
      const status = await getHubStatus();
      if (!status.reachable) {
        return {
          ok: false,
          error: `Hub updated but did not respond yet. Check logs at ${status.localHub.logPath}.`,
          status,
        };
      }
      return {
        ok: true,
        status,
        message: status.serviceVersion
          ? `Updated local Machines hub to ${status.serviceVersion}.`
          : "Updated local Machines hub.",
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Remote hub: ask its authenticated POST /update endpoint to self-update and restart.
  if (!current.baseUrl || !current.reachable) {
    return {
      ok: false,
      error: current.error || "Machines hub is not reachable.",
      status: current,
    };
  }
  try {
    const resp = await fetch(`${current.baseUrl}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options.targetRef ? { ref: options.targetRef } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(180_000),
    });
    if (resp.status === 404 || resp.status === 405) {
      return {
        ok: false,
        error:
          "This Machines hub predates remote self-updates. Update it once on that host to enable automatic updates.",
        status: current,
      };
    }
    const body = (await resp.json().catch(() => null)) as
      | { ok?: boolean; error?: string; version?: string; restarting?: boolean }
      | null;
    if (!resp.ok || !body?.ok) {
      return {
        ok: false,
        error: body?.error || `Hub update failed (HTTP ${resp.status}).`,
        status: current,
      };
    }
    if (body.restarting) {
      await waitForHubRestart(current.baseUrl);
    }
    invalidateMachineSnapshotCache();
    const status = await getHubStatus();
    if (!status.reachable) {
      return {
        ok: false,
        error: "Hub update succeeded, but the hub has not come back online yet.",
        status,
      };
    }
    return {
      ok: true,
      status,
      message: status.serviceVersion
        ? `Updated Machines hub to ${status.serviceVersion}.`
        : "Updated Machines hub.",
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      status: current,
    };
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function renderMacReporterPlist(label: string, args: string[], interval: number, logPath: string): string {
  const argsXml = args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>StartInterval</key>
  <integer>${interval}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
}

export async function installLocalReporter(rawHubUrl?: string): Promise<HubActionResult> {
  const dataDir = defaultHubDataDir();
  const config = await readMachinesConfig().catch(() => null);
  const target = rawHubUrl?.trim() || config?.url;
  if (!target) {
    return { ok: false, error: "Connect to a hub first." };
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeHubUrl(target).baseUrl;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid hub URL." };
  }

  const venvPy = venvPythonPath(dataDir);
  if (existsSync(venvPy)) {
    try {
      await execFileAsync(
        venvPy,
        ["-m", "relay_machines", "install-reporter", "--hub", baseUrl, "--data-dir", dataDir, "--json"],
        45_000,
      );
      invalidateMachineSnapshotCache();
      const status = await getHubStatus();
      return { ok: true, status, message: "Health reporting enabled for this device." };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Lightweight path: no hub venv needed on client machines — only stdlib Python 3.9+!
  const py = await findSystemPython(9);
  if (!py) {
    return {
      ok: false,
      error: "Python 3.9+ is required to run the background health reporter on this device.",
    };
  }

  try {
    await mkdir(join(dataDir, "logs"), { recursive: true });
    const scriptPath = join(dataDir, "report.py");
    const bundled = resolveBundledHubSource();
    if (bundled && existsSync(join(bundled, "report.py"))) {
      await copyFile(join(bundled, "report.py"), scriptPath);
    } else {
      const resp = await fetch(`${baseUrl}/report.py`, {
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          error: `Could not download report.py from ${baseUrl}/report.py (HTTP ${resp.status}). Update your hub first.`,
        };
      }
      await writeFile(scriptPath, await resp.text(), "utf8");
    }

    const logPath = join(dataDir, "logs", "reporter.log");
    if (process.platform === "darwin") {
      const agentsDir = join(homedir(), "Library", "LaunchAgents");
      await mkdir(agentsDir, { recursive: true });
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      for (const item of [
        { label: MAC_REPORTER_LABEL, interval: 300, extra: [] as string[] },
        { label: MAC_REPORTER_FULL_LABEL, interval: 3600, extra: ["--full"] },
      ]) {
        const plistPath = join(agentsDir, `${item.label}.plist`);
        await writeFile(
          plistPath,
          renderMacReporterPlist(
            item.label,
            [py.bin, ...py.prefixArgs, scriptPath, "--hub", baseUrl, ...item.extra],
            item.interval,
            logPath,
          ),
          "utf8",
        );
        await execFileAsync("launchctl", ["bootout", `gui/${uid}/${item.label}`]).catch(() => undefined);
        await execFileAsync("launchctl", ["bootstrap", `gui/${uid}`, plistPath]).catch(() =>
          execFileAsync("launchctl", ["load", "-w", plistPath]),
        );
      }
    } else if (process.platform === "win32") {
      const pyExe = py.bin.toLowerCase().endsWith("python.exe")
        ? py.bin.replace(/python\.exe$/i, "pythonw.exe")
        : py.bin;
      const exe = existsSync(pyExe) ? pyExe : py.bin;
      const prefix = py.prefixArgs.length > 0 ? `${py.prefixArgs.join(" ")} ` : "";
      await execFileAsync("schtasks", [
        "/Create", "/F", "/SC", "MINUTE", "/MO", "5",
        "/TN", WIN_REPORTER_TASK,
        "/TR", `"${exe}" ${prefix}"${scriptPath}" --hub ${baseUrl}`,
      ]);
      await execFileAsync("schtasks", [
        "/Create", "/F", "/SC", "HOURLY", "/MO", "1",
        "/TN", WIN_REPORTER_FULL_TASK,
        "/TR", `"${exe}" ${prefix}"${scriptPath}" --hub ${baseUrl} --full`,
      ]);
    } else {
      const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
      const unitDir = join(configHome, "systemd", "user");
      await mkdir(unitDir, { recursive: true });
      for (const item of [
        { unit: LINUX_REPORTER_UNIT, period: "5min", extra: "" },
        { unit: LINUX_REPORTER_FULL_UNIT, period: "1h", extra: " --full" },
      ]) {
        const quotedArgs = [py.bin, ...py.prefixArgs, scriptPath]
          .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
          .join(" ");
        await writeFile(
          join(unitDir, `${item.unit}.service`),
          `[Unit]\nDescription=Relay Machines Reporter (${item.period})\n\n[Service]\nType=oneshot\nExecStart=${quotedArgs} --hub '${baseUrl.replaceAll("'", "'\\''")}'${item.extra}\n`,
          "utf8",
        );
        await writeFile(
          join(unitDir, `${item.unit}.timer`),
          `[Unit]\nDescription=Relay Machines Reporter Timer (${item.period})\n\n[Timer]\nOnBootSec=1min\nOnUnitActiveSec=${item.period}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`,
          "utf8",
        );
      }
      await execFileAsync("systemctl", ["--user", "daemon-reload"]);
      await execFileAsync("systemctl", [
        "--user",
        "enable",
        "--now",
        `${LINUX_REPORTER_UNIT}.timer`,
        `${LINUX_REPORTER_FULL_UNIT}.timer`,
      ]);
    }

    // Run an immediate report so the device shows up right away.
    await execFileAsync(py.bin, [...py.prefixArgs, scriptPath, "--hub", baseUrl], 30_000);
    invalidateMachineSnapshotCache();
    const status = await getHubStatus();
    return { ok: true, status, message: "Health reporting enabled for this device." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function uninstallLocalReporter(): Promise<HubActionResult> {
  const dataDir = defaultHubDataDir();
  const venvPy = venvPythonPath(dataDir);
  try {
    if (existsSync(venvPy)) {
      await execFileAsync(
        venvPy,
        ["-m", "relay_machines", "uninstall-reporter", "--data-dir", dataDir, "--json"],
        30_000,
      );
    } else if (process.platform === "darwin") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      for (const label of [MAC_REPORTER_LABEL, MAC_REPORTER_FULL_LABEL]) {
        await execFileAsync("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => undefined);
        await rm(join(homedir(), "Library", "LaunchAgents", `${label}.plist`), { force: true });
      }
    } else if (process.platform === "win32") {
      for (const task of [WIN_REPORTER_TASK, WIN_REPORTER_FULL_TASK]) {
        await execFileAsync("schtasks", ["/Delete", "/F", "/TN", task]).catch(() => undefined);
      }
      await rm(join(dataDir, "report.py"), { force: true });
    } else {
      const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
      const unitDir = join(configHome, "systemd", "user");
      for (const unit of [LINUX_REPORTER_UNIT, LINUX_REPORTER_FULL_UNIT]) {
        await execFileAsync("systemctl", ["--user", "disable", "--now", `${unit}.timer`]).catch(
          () => undefined,
        );
        await rm(join(unitDir, `${unit}.timer`), { force: true });
        await rm(join(unitDir, `${unit}.service`), { force: true });
      }
      await execFileAsync("systemctl", ["--user", "daemon-reload"]).catch(() => undefined);
    }
    const status = await getHubStatus();
    return { ok: true, status, message: "Health reporting disabled on this device." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
