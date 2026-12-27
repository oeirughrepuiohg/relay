import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowUpCircleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  PlayIcon,
  RadioIcon,
  RefreshCwIcon,
  ServerIcon,
  SquareIcon,
  Trash2Icon,
  UnplugIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { notifyRelayHubStatusChanged } from "../sidebar/hubUpdate";
import { notifyMachineFeedChanged } from "../sidebar/RelayMachines";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsSearchTarget } from "./settingsLayout";
import { refreshRelayThemeSync } from "./themeSync";

export type LocalHubStatus = {
  readonly platform: string;
  readonly installed: boolean;
  readonly running: boolean;
  readonly healthy: boolean;
  readonly host: string | null;
  readonly port: number;
  readonly url: string | null;
  readonly machinesUrl: string | null;
  readonly mcpUrl: string | null;
  readonly dataDir: string;
  readonly logPath: string;
  readonly reporterInstalled: boolean;
  readonly tailscaleAvailable: boolean;
  readonly tailscaleIp: string | null;
  readonly tailscaleName: string | null;
  readonly tailscaleDns: string | null;
  readonly uvAvailable: boolean;
  readonly pythonAvailable: boolean;
  readonly pythonVersion: string | null;
  readonly canInstall: boolean;
  readonly bundledSource: boolean;
};

export type HubStatusPayload = {
  readonly configured: boolean;
  readonly configUrl: string | null;
  readonly baseUrl: string | null;
  readonly dashboardUrl: string | null;
  readonly mcpUrl: string | null;
  readonly host: string | null;
  readonly reachable: boolean;
  readonly error: string | null;
  readonly hubDevice: string | null;
  readonly selfDevice: string | null;
  readonly machinesCount: number | null;
  readonly alertsCount: number | null;
  readonly themeSync: boolean | null;
  readonly serviceVersion?: string | null;
  readonly bundledVersion?: string | null;
  readonly updateAvailable?: boolean;
  readonly canSelfUpdate?: boolean;
  readonly installMode?: string | null;
  readonly isHostedHere: boolean;
  readonly localHub: LocalHubStatus;
};

export type DiscoveredHub = {
  readonly name: string;
  readonly host: string;
  readonly baseUrl: string;
  readonly machinesUrl: string;
  readonly mcpUrl: string;
  readonly dashboardUrl: string;
  readonly hubDevice: string | null;
  readonly machinesCount: number;
  readonly alertsCount: number;
  readonly themeSync: boolean | null;
};

type HubActionResult =
  | { readonly ok: true; readonly status: HubStatusPayload; readonly message?: string }
  | { readonly ok: false; readonly error: string; readonly status?: HubStatusPayload };

const REPO_INSTALL_SPEC =
  "git+https://github.com/oeirughrepuiohg/relay.git#subdirectory=machines/service";

function hasHubBridge(): boolean {
  return typeof window !== "undefined" && typeof window.relayMachines?.hubStatus === "function";
}

async function fetchHubStatus(): Promise<HubStatusPayload | null> {
  const api = window.relayMachines;
  if (!api?.hubStatus) return null;
  try {
    return JSON.parse(await api.hubStatus()) as HubStatusPayload;
  } catch {
    return null;
  }
}

function openExternalUrl(url: string): void {
  try {
    void ensureLocalApi().shell.openExternal(url);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function notifyHubChanged(): void {
  notifyMachineFeedChanged();
  refreshRelayThemeSync();
  notifyRelayHubStatusChanged();
}

function platformServiceLabel(platform: string): string {
  if (platform === "darwin") return "macOS LaunchAgent";
  if (platform === "win32") return "Windows Scheduled Task";
  return "systemd user service";
}

function CopySnippet({ label, command }: { readonly label: string; readonly command: string }) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toastManager.add({ type: "success", title: gt`Copied command` });
    },
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy command` }),
  });

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium text-muted-foreground">{label}</span>
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Copy ${{ label }}`}
          onClick={() => copyToClipboard(command)}
        >
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          {copied ? gt`Copied` : gt`Copy`}
        </Button>
      </div>
      <pre className="overflow-x-auto rounded-md border border-border/70 bg-background/80 px-2.5 py-2 font-mono text-2xs text-foreground">
        {command}
      </pre>
    </div>
  );
}

export function HubSetupDialog({
  open,
  onOpenChange,
  status: initialStatus,
  onStatusChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly status?: HubStatusPayload | null;
  readonly onStatusChange?: (status: HubStatusPayload | null) => void;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<HubStatusPayload | null>(initialStatus ?? null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredHub[]>([]);
  const [scanning, setScanning] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [address, setAddress] = useState("");
  const [portInput, setPortInput] = useState("8765");
  const [ntfyUrl, setNtfyUrl] = useState("");
  const [showAdvancedHost, setShowAdvancedHost] = useState(false);
  const [snippetTab, setSnippetTab] = useState<"unix" | "windows" | "other-hub">("unix");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { copyToClipboard: copyMcp } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`MCP URL copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy MCP URL` }),
  });

  useEffect(() => {
    if (initialStatus !== undefined) {
      setStatus(initialStatus);
    }
  }, [initialStatus]);

  const applyStatus = useCallback(
    (next: HubStatusPayload | null) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const runScan = useCallback(async () => {
    const api = window.relayMachines;
    if (!api?.hubScan) return;
    setScanning(true);
    try {
      const found = JSON.parse(await api.hubScan()) as DiscoveredHub[];
      setDiscovered(Array.isArray(found) ? found : []);
      setHasScanned(true);
    } catch {
      setDiscovered([]);
      setHasScanned(true);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !hasHubBridge()) return;
    let cancelled = false;
    setError(null);
    setLoadingStatus(true);
    void fetchHubStatus().then((fresh) => {
      if (cancelled) return;
      setLoadingStatus(false);
      if (fresh) {
        applyStatus(fresh);
        if (!fresh.configured && !fresh.localHub.installed) {
          void runScan();
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, applyStatus, runScan]);

  async function handleConnect(rawUrl: string) {
    const api = window.relayMachines;
    if (!api?.hubConnect) return;
    setBusyAction("connect");
    setError(null);
    try {
      const result = JSON.parse(await api.hubConnect(rawUrl)) as HubActionResult;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      applyStatus(result.status);
      setAddress("");
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title: gt`Connected to hub`,
        description: result.status.baseUrl ?? undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Could not connect to hub.`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnect() {
    const api = window.relayMachines;
    if (!api?.hubDisconnect) return;
    setBusyAction("disconnect");
    setError(null);
    try {
      const result = JSON.parse(await api.hubDisconnect()) as HubActionResult;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      applyStatus(result.status);
      notifyHubChanged();
      toastManager.add({ type: "success", title: gt`Disconnected from hub` });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Could not disconnect from hub.`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSetupLocal() {
    const api = window.relayMachines;
    if (!api?.hubSetupLocal) return;
    const parsedPort = Number.parseInt(portInput.trim() || "8765", 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError(gt`Enter a valid port between 1 and 65535.`);
      return;
    }
    setBusyAction("setup-local");
    setError(null);
    try {
      const payload = JSON.stringify({
        port: parsedPort,
        ...(ntfyUrl.trim() ? { ntfyUrl: ntfyUrl.trim() } : {}),
      });
      const result = JSON.parse(await api.hubSetupLocal(payload)) as HubActionResult;
      if (result.status) {
        applyStatus(result.status);
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title: gt`Hub started on this device`,
        description: result.status.baseUrl ?? undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Could not set up hub on this device.`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleControlLocal(action: "start" | "stop" | "uninstall") {
    const api = window.relayMachines;
    if (!api?.hubControlLocal) return;
    setBusyAction(`local-${action}`);
    setError(null);
    try {
      const result = JSON.parse(await api.hubControlLocal(action)) as HubActionResult;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      applyStatus(result.status);
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title:
          action === "start"
            ? gt`Local hub started`
            : action === "stop"
              ? gt`Local hub stopped`
              : gt`Local hub uninstalled`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Hub action failed.`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateHub() {
    const api = window.relayMachines;
    if (!api?.hubUpdate) return;
    setBusyAction("update");
    setError(null);
    try {
      const result = JSON.parse(await api.hubUpdate("{}")) as HubActionResult;
      if (result.status) {
        applyStatus(result.status);
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title: gt`Machines hub updated`,
        description: result.message,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Could not update Machines hub.`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReporterToggle(enable: boolean) {
    const api = window.relayMachines;
    if (!api?.hubInstallReporter || !api?.hubUninstallReporter) return;
    setBusyAction("reporter");
    setError(null);
    try {
      const raw = enable
        ? await api.hubInstallReporter(status?.baseUrl ?? "")
        : await api.hubUninstallReporter();
      const result = JSON.parse(raw) as HubActionResult;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      applyStatus(result.status);
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title: enable
          ? gt`Health reporting enabled on this device`
          : gt`Health reporting disabled on this device`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : gt`Could not update reporter.`);
    } finally {
      setBusyAction(null);
    }
  }

  const local = status?.localHub;
  const activeBase = status?.baseUrl || local?.url || "http://monitor:8765";
  const busy = busyAction !== null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Machines hub</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Optional Tailscale service for always-on alerts, disk and memory readings, theme sync,
              and an MCP machine registry.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive wrap-anywhere"
            >
              {error}
            </div>
          ) : null}

          {loadingStatus && !status ? (
            <p role="status" className="text-xs text-muted-foreground">
              <T>Checking hub status…</T>
            </p>
          ) : null}

          {status && (status.configured || status.localHub.installed) ? (
            <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        status.reachable
                          ? "bg-success"
                          : status.localHub.installed && !status.localHub.running
                            ? "bg-muted-foreground/50"
                            : "bg-warning",
                      )}
                    />
                    <span className="text-sm font-medium text-foreground">
                      {status.isHostedHere
                        ? gt`Hosted on this device`
                        : status.hubDevice || status.host || gt`Configured hub`}
                    </span>
                    <span className="rounded-full border border-border/70 bg-background/70 px-1.5 py-0.5 text-2xs text-muted-foreground">
                      {status.reachable
                        ? gt`Connected`
                        : status.localHub.installed && !status.localHub.running
                          ? gt`Stopped`
                          : gt`Unavailable`}
                    </span>
                  </div>
                  <p className="truncate text-xs text-muted-foreground">
                    {status.baseUrl || status.localHub.url}
                    {status.reachable && status.machinesCount !== null
                      ? ` · ${
                          status.machinesCount === 1
                            ? gt`1 machine`
                            : gt`${{ count: status.machinesCount }} machines`
                        }`
                      : ""}
                    {status.reachable && status.serviceVersion
                      ? ` · v${status.serviceVersion}`
                      : ""}
                    {status.reachable && status.themeSync ? ` · ${gt`Theme sync ready`}` : ""}
                  </p>
                  {!status.reachable && status.error ? (
                    <p className="text-xs text-warning-foreground wrap-anywhere">{status.error}</p>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {status.reachable && status.updateAvailable && window.relayMachines?.hubUpdate ? (
                  <Button
                    size="xs"
                    variant="default"
                    disabled={busy}
                    onClick={() => void handleUpdateHub()}
                  >
                    <ArrowUpCircleIcon className="size-3" />
                    {busyAction === "update" ? gt`Updating hub…` : gt`Update hub`}
                  </Button>
                ) : null}
                {status.dashboardUrl && status.reachable ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => openExternalUrl(status.dashboardUrl!)}
                  >
                    <ExternalLinkIcon className="size-3" />
                    <T>Open dashboard</T>
                  </Button>
                ) : null}
                {status.mcpUrl && status.reachable ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => copyMcp(status.mcpUrl!)}
                  >
                    <CopyIcon className="size-3" />
                    <T>Copy MCP URL</T>
                  </Button>
                ) : null}
                {status.localHub.installed ? (
                  <>
                    {status.localHub.running ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleControlLocal("stop")}
                      >
                        <SquareIcon className="size-3" />
                        {busyAction === "local-stop" ? gt`Stopping…` : gt`Stop hub`}
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="default"
                        disabled={busy}
                        onClick={() => void handleControlLocal("start")}
                      >
                        <PlayIcon className="size-3" />
                        {busyAction === "local-start" ? gt`Starting…` : gt`Start hub`}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      disabled={busy}
                      onClick={() => void handleControlLocal("uninstall")}
                    >
                      <Trash2Icon className="size-3" />
                      {busyAction === "local-uninstall" ? gt`Removing…` : gt`Uninstall`}
                    </Button>
                  </>
                ) : null}
                {status.configured && !status.localHub.installed ? (
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    disabled={busy}
                    onClick={() => void handleDisconnect()}
                  >
                    <UnplugIcon className="size-3" />
                    {busyAction === "disconnect" ? gt`Disconnecting…` : gt`Disconnect`}
                  </Button>
                ) : null}
              </div>

              {status.configured && status.reachable && !status.isHostedHere ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">
                      <T>Health reporting on this device</T>
                    </p>
                    <p className="text-muted-foreground">
                      {status.localHub.reporterInstalled
                        ? gt`Sending disk, memory, and load snapshots every 5 minutes.`
                        : gt`Send disk, memory, and load readings from this computer to the hub.`}
                    </p>
                  </div>
                  <Button
                    size="xs"
                    variant={status.localHub.reporterInstalled ? "ghost-muted" : "outline"}
                    disabled={busy}
                    onClick={() => void handleReporterToggle(!status.localHub.reporterInstalled)}
                  >
                    <ActivityIcon className="size-3" />
                    {busyAction === "reporter"
                      ? gt`Updating…`
                      : status.localHub.reporterInstalled
                        ? gt`Disable reporting`
                        : gt`Enable reporting`}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Discover existing hubs on Tailscale */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  <T>Find a hub on Tailscale</T>
                </h3>
                <p className="text-xs text-muted-foreground">
                  <T>Scan online computers on your tailnet for a running hub.</T>
                </p>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={scanning || busy}
                onClick={() => void runScan()}
              >
                <RefreshCwIcon className={cn("size-3", scanning && "animate-spin")} />
                {scanning ? gt`Scanning…` : gt`Scan tailnet`}
              </Button>
            </div>

            {discovered.length > 0 ? (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/60">
                {discovered.map((item) => {
                  const isCurrent = status?.baseUrl === item.baseUrl;
                  return (
                    <div
                      key={item.baseUrl}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-foreground">{item.name}</p>
                        <p className="truncate text-muted-foreground">
                          {item.baseUrl} ·{" "}
                          {item.machinesCount === 1
                            ? gt`1 machine`
                            : gt`${{ count: item.machinesCount }} machines`}
                        </p>
                      </div>
                      <Button
                        size="xs"
                        variant={isCurrent ? "ghost-muted" : "default"}
                        disabled={busy || isCurrent}
                        onClick={() => void handleConnect(item.baseUrl)}
                      >
                        {isCurrent ? gt`Connected` : gt`Connect`}
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : hasScanned && !scanning ? (
              <p className="text-xs text-muted-foreground">
                <T>No running hubs found on port 8765. Start one below or enter an address.</T>
              </p>
            ) : null}
          </div>

          {/* Host on this device */}
          {local && !local.installed ? (
            <div className="space-y-2.5 rounded-xl border border-border/70 bg-card/60 p-3">
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold text-foreground">
                  <T>Host hub on this device</T>
                </h3>
                <p className="text-xs text-muted-foreground">
                  {gt`Installs a lightweight background service (${{ service: platformServiceLabel(local.platform) }}) bound to your Tailscale IP so alerts and theme sync keep running even when Relay is closed.`}
                </p>
              </div>

              <div className="flex flex-wrap gap-2 text-2xs">
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5",
                    local.tailscaleAvailable
                      ? "border-success/35 bg-success/10 text-success"
                      : "border-warning/35 bg-warning-surface text-warning-foreground",
                  )}
                >
                  {local.tailscaleAvailable
                    ? gt`Tailscale ready (${{ host: local.tailscaleName || local.tailscaleIp || "connected" }})`
                    : gt`Tailscale not running`}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5",
                    local.uvAvailable || local.pythonAvailable
                      ? "border-success/35 bg-success/10 text-success"
                      : "border-warning/35 bg-warning-surface text-warning-foreground",
                  )}
                >
                  {local.uvAvailable
                    ? gt`uv ready`
                    : local.pythonAvailable
                      ? gt`Python ${{ version: local.pythonVersion ?? "3" }} ready`
                      : gt`Install uv or Python 3.10+`}
                </span>
              </div>

              {showAdvancedHost ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="space-y-1 text-2xs text-muted-foreground">
                    <span>
                      <T>Port</T>
                    </span>
                    <Input
                      size="compact"
                      value={portInput}
                      disabled={busy}
                      onChange={(e) => setPortInput(e.target.value)}
                      placeholder="8765"
                    />
                  </label>
                  <label className="space-y-1 text-2xs text-muted-foreground">
                    <span>
                      <T>ntfy push URL (optional)</T>
                    </span>
                    <Input
                      size="compact"
                      value={ntfyUrl}
                      disabled={busy}
                      onChange={(e) => setNtfyUrl(e.target.value)}
                      placeholder="https://ntfy.sh/my-topic"
                    />
                  </label>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  onClick={() => setShowAdvancedHost((prev) => !prev)}
                >
                  {showAdvancedHost ? gt`Hide options` : gt`Port & push alert options`}
                </button>
                <Button
                  size="xs"
                  variant="default"
                  disabled={busy || !local.canInstall}
                  onClick={() => void handleSetupLocal()}
                >
                  <ServerIcon className="size-3" />
                  {busyAction === "setup-local"
                    ? gt`Installing & starting…`
                    : gt`Host hub on this device`}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Manual address */}
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-foreground">
              <T>Connect by address</T>
            </h3>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (address.trim()) void handleConnect(address);
              }}
            >
              <Input
                size="compact"
                className="flex-1"
                value={address}
                disabled={busy}
                aria-label={gt`Hub address`}
                placeholder={gt`monitor, 100.x.y.z, or http://monitor:8765`}
                onChange={(e) => setAddress(e.target.value)}
              />
              <Button size="xs" variant="outline" type="submit" disabled={busy || !address.trim()}>
                {busyAction === "connect" ? gt`Testing…` : gt`Connect`}
              </Button>
            </form>
          </div>

          {/* Setup commands for other machines */}
          <div className="space-y-2 border-t border-border/60 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Set up on another machine</T>
              </h3>
              <div className="flex items-center gap-1 text-2xs">
                {(
                  [
                    ["unix", gt`macOS / Linux`],
                    ["windows", gt`Windows`],
                    ["other-hub", gt`New hub`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={cn(
                      "rounded-md px-2 py-0.5 transition-colors",
                      snippetTab === id
                        ? "bg-muted font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => setSnippetTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {snippetTab === "unix" ? (
              <div className="space-y-2">
                <CopySnippet
                  label={gt`Install scheduled reporter (macOS & Linux)`}
                  command={`uv tool install "${REPO_INSTALL_SPEC}" && relay-machines install-reporter --hub ${activeBase}`}
                />
                <CopySnippet
                  label={gt`One-shot test (no install needed)`}
                  command={`curl -fsSL ${activeBase}/report.py | python3 - --hub ${activeBase}`}
                />
              </div>
            ) : snippetTab === "windows" ? (
              <div className="space-y-2">
                <CopySnippet
                  label={gt`Install scheduled reporter (Windows PowerShell)`}
                  command={`uv tool install "${REPO_INSTALL_SPEC}"; relay-machines install-reporter --hub ${activeBase}`}
                />
                <CopySnippet
                  label={gt`One-shot test (Windows PowerShell)`}
                  command={`irm ${activeBase}/report.py | python - --hub ${activeBase}`}
                />
              </div>
            ) : (
              <CopySnippet
                label={gt`Install hub on any always-on macOS, Linux, or Windows machine`}
                command={`uv tool install "${REPO_INSTALL_SPEC}" && relay-machines install`}
              />
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function HubSettingsSection({ initialOpen = false }: { readonly initialOpen?: boolean }) {
  const gt = useGT();
  const [status, setStatus] = useState<HubStatusPayload | null>(null);
  const [dialogOpen, setDialogOpen] = useState(initialOpen);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [updatingHub, setUpdatingHub] = useState(false);

  const { copyToClipboard: copyMcp } = useCopyToClipboard({
    onCopy: () => {
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 1800);
      toastManager.add({ type: "success", title: gt`MCP URL copied` });
    },
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy MCP URL` }),
  });

  async function handleQuickUpdate() {
    const api = window.relayMachines;
    if (!api?.hubUpdate || updatingHub) return;
    setUpdatingHub(true);
    try {
      const result = JSON.parse(await api.hubUpdate("{}")) as HubActionResult;
      if (result.status) setStatus(result.status);
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not update Machines hub`,
          description: result.error,
        });
        return;
      }
      notifyHubChanged();
      toastManager.add({
        type: "success",
        title: gt`Machines hub updated`,
        description: result.message,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not update Machines hub`,
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setUpdatingHub(false);
    }
  }

  useEffect(() => {
    if (initialOpen) setDialogOpen(true);
  }, [initialOpen]);

  useEffect(() => {
    if (!hasHubBridge()) return;
    let cancelled = false;
    void fetchHubStatus().then((fresh) => {
      if (!cancelled) setStatus(fresh);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!hasHubBridge()) return null;

  const connected = status?.configured && status.reachable;
  const localStopped = Boolean(status?.localHub.installed && !status.localHub.running);
  const dotClass = connected
    ? "bg-success"
    : status?.configured
      ? "bg-warning"
      : localStopped
        ? "bg-muted-foreground/50"
        : "bg-muted-foreground/40";

  return (
    <SettingsSearchTarget id="relay-hub">
      <SettingsGroup>
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-foreground">
              <RadioIcon className="size-4" />
              <span
                className={cn(
                  "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card",
                  dotClass,
                )}
              />
            </span>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-semibold text-foreground">
                  <T>Machines hub</T>
                </span>
                {status?.isHostedHere && status.localHub.installed ? (
                  <span className="inline-flex items-center rounded-full border border-info/35 bg-info/10 px-1.5 py-0.5 text-2xs font-medium text-info">
                    <T>This device</T>
                  </span>
                ) : null}
                <span
                  className={cn(
                    "inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-medium",
                    connected
                      ? "border-success/35 bg-success/10 text-success"
                      : status?.configured
                        ? "border-warning/35 bg-warning-surface text-warning-foreground"
                        : "border-border/70 bg-muted/60 text-muted-foreground",
                  )}
                >
                  {connected
                    ? gt`Connected`
                    : localStopped
                      ? gt`Stopped`
                      : status?.configured
                        ? gt`Unavailable`
                        : gt`Optional`}
                </span>
                {connected && status.machinesCount !== null ? (
                  <span className="text-2xs text-muted-foreground">
                    {status.machinesCount === 1
                      ? gt`1 machine`
                      : gt`${{ count: status.machinesCount }} machines`}
                  </span>
                ) : null}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {connected
                  ? status.baseUrl
                  : status?.configured
                    ? status.error || status.baseUrl
                    : gt`Always-on alerts, health readings, theme sync, and MCP registry on any Linux, macOS, or Windows host.`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {connected && status.updateAvailable && window.relayMachines?.hubUpdate ? (
              <Button
                size="xs"
                variant="default"
                disabled={updatingHub}
                onClick={() => void handleQuickUpdate()}
              >
                <ArrowUpCircleIcon className="size-3" />
                {updatingHub ? gt`Updating…` : gt`Update hub`}
              </Button>
            ) : null}
            {connected && status.dashboardUrl ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => openExternalUrl(status.dashboardUrl!)}
              >
                <ExternalLinkIcon className="size-3" />
                <T>Dashboard</T>
              </Button>
            ) : null}
            {connected && status.mcpUrl ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => copyMcp(status.mcpUrl!)}
              >
                {copiedMcp ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                {copiedMcp ? gt`Copied MCP` : gt`Copy MCP`}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant={connected ? "outline" : "default"}
              onClick={() => setDialogOpen(true)}
            >
              {status?.configured || status?.localHub.installed ? gt`Manage hub` : gt`Set up hub`}
            </Button>
          </div>
        </div>
      </SettingsGroup>

      <HubSetupDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        status={status}
        onStatusChange={setStatus}
      />
    </SettingsSearchTarget>
  );
}
