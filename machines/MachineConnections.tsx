import { hasSavedBearerRoute, environmentMcpUrl } from "@t3tools/client-runtime/connection";
import { APP_VERSION } from "~/branding";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { toastManager } from "../ui/toast";
import { SettingsSearchTarget } from "./settingsLayout";
import { openUseInAnotherApp } from "../mcp/useInAnotherAppDialogStore";
import { environmentCatalog } from "~/connection/catalog";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { AccessClientsSettings, ALL_CLIENTS_SECTION_ID } from "./AccessClientsSettings";
import { ConnectDeviceApprovalSettings } from "./ConnectDeviceApprovalSettings";
import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";
import { useAtomValue } from "@effect/atom-react";
import { delegatableScopes } from "@t3tools/client-runtime/environment-access";
import { linkBatchFailureLabel, linkWithMintedCode } from "@t3tools/client-runtime/link-batch";
import { peerLinkStatusText } from "@t3tools/client-runtime/link-form";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthPairingCredentialResult } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  EllipsisIcon,
  LaptopIcon,
  LinkIcon,
  PencilIcon,
  PlusIcon,
  ServerIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { type ReactElement, type ReactNode, useRef, useState } from "react";

import { connectSshEnvironment } from "~/connection/onboarding";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useNowMinute } from "~/hooks/useNowMinute";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { cn } from "~/lib/utils";
import {
  type EnvironmentPresentation,
  useRelayEnvironmentDiscovery,
  useEnvironments,
} from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines, usePeerLinkHosts } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import {
  usePreparedConnection,
  useEnvironmentSessionState,
  useEnvironmentsWithScope,
} from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  Investigate,
  type Machine,
  useDismissedAlerts,
  useMachineAssociations,
  useMachineFeed,
} from "../sidebar/RelayMachines";
import { monitorOnly } from "../sidebar/machineAssociations";
import {
  OutdatedServerUpdateAction,
  ServerUpdateAction,
  ServerUpdateProgress,
} from "../ServerUpdateAction";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { type PairingLinkSharing } from "./AccessClientsSettings";
import { CreatePairingLink } from "./AuthorizedClientsSettings";
import { ConnectionDiagnosisPanel, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import {
  formatDesktopSshConnectionError,
  parseManualDesktopSshTarget,
} from "./ConnectionsSettings.logic";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";
import { HubSettingsSection } from "./HubSettings";
import { useEnvironmentTransportLabel } from "./EnvironmentRow";
import {
  LinkEnvironmentDialog,
  useForgetPeerLink,
} from "./LinkedEnvironmentsSettings";
import { RenameEnvironmentDialog } from "./RenameEnvironmentDialog";
import { useCopyMcpUrl, savedBackendStatus } from "./SavedEnvironmentRows";
import { SessionPermissions } from "./SessionPermissions";
import { SettingsGroup } from "./SettingsGroup";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

type Candidate = { id: string; name: string; host: string; username: string; port: string };

const LOCAL_SERVER_HASH_TARGETS = new Set([
  "connections-environment",
  "local-environment",
  "keep-running-in-tray",
  "network-access",
  "tailscale-https",
  "wsl-backend",
  "mcp-url",
  "this-app",
  "background",
]);

/** The ones of those behind this device's Advanced line. */
const LOCAL_ADVANCED_HASH_TARGETS = new Set([
  "keep-running-in-tray",
  "tailscale-https",
  "wsl-backend",
  "mcp-url",
  "background",
]);
const CLIENT_HASH_TARGETS = new Set([
  ALL_CLIENTS_SECTION_ID,
  "authorized-clients",
  "connect-device-approval",
]);
/** Targets the page shows without opening anything, or that open something of their own. */
const VISIBLE_HASH_TARGETS = new Set([
  "",
  "remote-environments",
  "create-pairing-link",
  "linked-environments",
  "relay-hub",
  "shared-threads",
]);

/** The part of the page a link to one of its settings has to open. */
function sectionOfHashTarget(target: string) {
  if (LOCAL_ADVANCED_HASH_TARGETS.has(target)) return "primary-advanced";
  if (VISIBLE_HASH_TARGETS.has(target) || LOCAL_SERVER_HASH_TARGETS.has(target)) return null;
  return CLIENT_HASH_TARGETS.has(target) ? "clients" : "routing";
}

/** A part of the page most visits don't need: one line until it is opened. */
function PageFold({
  title,
  summary,
  open,
  onOpenChange,
  inMachine = false,
  children,
}: {
  readonly title: string;
  readonly summary: string;
  /** Inside one machine, and quieter, so it doesn't read as a part of the page. */
  readonly inMachine?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4">
        <span
          className={cn(
            "shrink-0 font-medium",
            inMachine ? "text-xs text-muted-foreground" : "text-sm",
          )}
        >
          {title}
        </span>
        <span className="min-w-0 grow truncate text-xs text-muted-foreground">{summary}</span>
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="divide-y divide-border/50 border-t border-border/50">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function machineUrgency(machine: Machine | undefined): number {
  if (!machine) return 0;
  return machine.alerts.some((a) => a.level === "critical") ? 2 : machine.alerts.length > 0 ? 1 : 0;
}

function isMonitoredHubServer(device: Machine): boolean {
  if (device.source !== "hub") return false;
  return (device.tags ?? []).some((tag) => {
    const normalized = tag.trim().toLowerCase();
    return normalized === "server" || normalized === "always-on";
  });
}

function ramPercent(machine: Machine): number | null {
  if (machine.ram == null || machine.ram <= 0 || machine.available == null) return null;
  const used = Math.max(0, machine.ram - machine.available);
  return Math.min(100, Math.max(0, Math.round((used / machine.ram) * 100)));
}

function ActiveThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const threads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  const count = threads.filter((t) =>
    ["preparing", "starting", "running"].includes(t.status),
  ).length;
  if (count === 0) return null;
  return <span>· {count === 1 ? gt`1 thread running` : gt`${{ count }} threads running`}</span>;
}

function MiniBar({
  percent,
  tone = "neutral",
}: {
  readonly percent: number;
  readonly tone?: "neutral" | "ok" | "warn";
}) {
  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <span
      aria-hidden
      className="inline-block h-1 w-7 overflow-hidden rounded-full bg-muted align-middle"
    >
      <span
        className={cn(
          "block h-full rounded-full",
          tone === "warn" ? "bg-warning" : tone === "ok" ? "bg-success" : "bg-foreground/45",
        )}
        style={{ width: `${clamped}%` }}
      />
    </span>
  );
}

function MachineTelemetrySubtext({
  machine,
  fallback,
}: {
  readonly machine: Machine | undefined;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  const fallbackContent = fallback ? (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
      {fallback}
    </div>
  ) : null;
  if (!machine) return fallbackContent;

  const ramPct = ramPercent(machine);
  const diskPct = machine.disk ? Math.round(machine.disk.used) : null;
  const diskWarn =
    diskPct !== null &&
    (diskPct >= 85 || machine.alerts.some((a) => a.key === `disk:${machine.disk?.mount}`));
  const reportLabel =
    machine.source === "tailscale"
      ? machine.last_report
        ? gt`Last seen ${{ seen: machine.last_report }}`
        : "Tailscale"
      : machine.last_report;

  const hasTelemetry = Boolean(
    machine.os ||
    ramPct !== null ||
    machine.ram != null ||
    machine.disk ||
    machine.load != null ||
    reportLabel,
  );
  if (!hasTelemetry) return fallbackContent;

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
      {machine.os ? <span>{machine.os}</span> : null}
      {ramPct !== null ? (
        <SharedTooltipTrigger
          label={gt`${{ free: machine.available }} GB free of ${{ total: machine.ram }} GB RAM`}
          render={
            <span tabIndex={0} className="inline-flex items-center gap-1.5">
              <span>RAM {ramPct}%</span>
              <MiniBar
                percent={ramPct}
                tone={ramPct >= 90 ? "warn" : ramPct <= 60 ? "ok" : "neutral"}
              />
            </span>
          }
        />
      ) : machine.ram != null ? (
        <span>{gt`${{ ram: machine.ram }} GB RAM`}</span>
      ) : null}
      {machine.disk && diskPct !== null ? (
        <SharedTooltipTrigger
          label={gt`${{ mount: machine.disk.mount }} · ${{ free: machine.disk.free }} GB free`}
          render={
            <span tabIndex={0} className="inline-flex items-center gap-1.5">
              <span className={diskWarn ? "text-warning-foreground" : undefined}>
                {machine.disk.mount === "/"
                  ? gt`Disk ${{ diskPct }}%`
                  : `${machine.disk.mount} ${diskPct}%`}
              </span>
              <MiniBar percent={diskPct} tone={diskWarn ? "warn" : "neutral"} />
            </span>
          }
        />
      ) : null}
      {machine.load != null ? <span>{gt`Load ${{ load: machine.load }}`}</span> : null}
      {reportLabel ? <span>{reportLabel}</span> : null}
    </div>
  );
}

function MachineInlineAlerts({
  machine,
  environmentId,
}: {
  readonly machine: Machine;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const { dismiss } = useDismissedAlerts();
  if (machine.alerts.length === 0) return null;
  return (
    <div className="space-y-1.5 px-3 pb-3 sm:pl-14 sm:pr-4">
      {machine.alerts.map((alert) => {
        const critical = alert.level === "critical";
        return (
          <div
            key={alert.key}
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
              critical
                ? "border-destructive/35 bg-destructive/8 text-destructive"
                : "border-warning/35 bg-warning-surface text-warning-foreground",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium wrap-anywhere">
              <TriangleAlertIcon className="size-3.5 shrink-0" />
              <span>{alert.message}</span>
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              <Investigate
                machine={machine.name}
                issue={alert.message}
                environmentId={environmentId}
                details={{
                  disk: machine.disk,
                  load: machine.load,
                  reported: machine.last_report,
                  since: alert.since,
                }}
              />
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Dismiss ${{ machine: machine.name }}: ${{ alert: alert.message }}`}
                title={gt`Dismiss alert`}
                onClick={() => dismiss(machine, alert)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MachineAgentLinksTab({
  environment,
  isSearchTarget,
}: {
  readonly environment: EnvironmentPresentation;
  readonly isSearchTarget?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const environmentId = environment.environmentId;
  const links = useEnvironmentQuery(peerLinkEnvironment.list({ environmentId, input: {} }), m);
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `machine-agent-links:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const connectedPeers = useEnvironments()
    .environments.filter(
      (e) => e.environmentId !== environmentId && e.connection.phase === "connected",
    )
    .map((e) => e.environmentId);

  const [batchOpen, setBatchOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);

  return (
    <SettingsSearchTarget
      id={isSearchTarget ? "linked-environments" : undefined}
      className="space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {gt`Machines that agents on ${{ machine: environment.label }} can delegate to`}
        </p>
        {canLink ? (
          <div className="flex items-center gap-1.5">
            {connectedPeers.length > 0 ? (
              <Button size="xs" variant="outline" onClick={() => setBatchOpen(true)}>
                <T>Link several…</T>
              </Button>
            ) : null}
            {batchOpen ? (
              <LinkSeveralEnvironmentsDialog
                open
                environmentId={environmentId}
                onOpenChange={setBatchOpen}
                preset={connectedPeers}
              />
            ) : null}
            <LinkEnvironmentDialog
              environmentId={environmentId}
              open={linkOpen}
              onOpenChange={setLinkOpen}
              trigger={
                <Button size="xs" variant="outline" onClick={() => setLinkOpen(true)}>
                  <PlusIcon className="size-3" />
                  {gt`Link agents`}
                </Button>
              }
            />
          </div>
        ) : null}
      </div>

      {links.error ? (
        <p className="text-xs text-destructive">{links.error}</p>
      ) : !links.data ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading agent links…</T>
        </p>
      ) : links.data.links.length === 0 ? (
        <p className="rounded-lg border border-border/60 bg-background/60 px-3 py-2.5 text-xs text-muted-foreground">
          <T>
            No agent links yet. Link another machine so agents here can launch and drive threads
            there.
          </T>
        </p>
      ) : (
        <div className="space-y-1.5">
          {links.data.links.map((link) => (
            <CompactAgentLinkRow
              key={link.environmentId}
              environmentId={environmentId}
              link={link}
              nowMinute={nowMinute}
            />
          ))}
        </div>
      )}
    </SettingsSearchTarget>
  );
}

/**
 * Replaces a link that stopped working, such as after the machine's address changed, with one at
 * the addresses this app reaches it at now. Null when this app cannot get a pairing code there.
 */
function useUpdatePeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const gt = useGT();
  const m = useMessages();
  const machine = useLinkableMachines(environmentId, true).find(
    (candidate) => candidate.environmentId === link.environmentId,
  );
  const writable = useEnvironmentsWithScope(machine ? [machine] : [], AuthAccessWriteScope);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  // The failure cause holds the pairing code; keep it out of the console.
  const create = useAtomCommand(peerLinkEnvironment.link, {
    label: "update agent link",
    reportFailure: false,
    reportDefect: false,
  });
  const [updating, setUpdating] = useState(false);
  if (
    !canLink ||
    !machine?.connected ||
    machine.urls.length === 0 ||
    !writable.has(machine.environmentId)
  ) {
    return null;
  }
  const update = async () => {
    setUpdating(true);
    const outcome = await linkWithMintedCode({
      machine,
      access: link.access,
      mint: mintPairingCodeOn,
      link: async (input) => {
        const result = await create({ environmentId, input });
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
    });
    setUpdating(false);
    toastManager.add(
      outcome.kind === "linked"
        ? { type: "success", title: gt`Link to ${{ label: link.label }} updated` }
        : {
            type: "error",
            title: gt`Could not update the link to ${{ label: link.label }}`,
            description: outcome.detail ?? linkBatchFailureLabel(outcome.failure, m),
          },
    );
  };
  return { updating, update };
}

function CompactAgentLinkRow({
  environmentId,
  link,
  nowMinute,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly nowMinute: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const { busy, forget } = useForgetPeerLink(environmentId, link);
  const status = peerLinkStatusText(health, m);
  const updateLink = useUpdatePeerLink(environmentId, link);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/70 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <ConnectionStatusDot
            tooltipText={status}
            dotClassName={
              health.kind === "reachable"
                ? health.expiresInDays === null
                  ? "bg-success"
                  : "bg-warning"
                : health.kind === "expired" || health.kind === "failing"
                  ? "bg-destructive"
                  : "bg-muted-foreground/30"
            }
            pingClassName={null}
          />
          <span
            className="truncate text-xs font-medium text-foreground"
            dir={textDirection(link.label)}
          >
            {link.label}
          </span>
          <span className="rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
            {m(accessConfig[link.access].label)}
          </span>
        </div>
        <p className="truncate text-2xs text-muted-foreground">
          {status}
          {link.urls.length > 0 ? ` · ${link.urls.join(", ")}` : ""}
        </p>
      </div>
      {updateLink !== null && health.kind !== "reachable" ? (
        <Button
          size="xs"
          variant="outline"
          disabled={busy || updateLink.updating}
          onClick={() => void updateLink.update()}
        >
          {updateLink.updating ? gt`Updating…` : gt`Update link`}
        </Button>
      ) : null}
      {canUnlink ? (
        <Button size="xs" variant="ghost-destructive" disabled={busy} onClick={() => void forget()}>
          {busy ? gt`Forgetting…` : gt`Forget`}
        </Button>
      ) : null}
    </div>
  );
}

function AgentLinksCountLabel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const links = useEnvironmentQuery(peerLinkEnvironment.list({ environmentId, input: {} }), m);
  const count = links.data?.links.length;
  return <>{count !== undefined ? gt`Agent access (${{ count }})` : gt`Agent access`}</>;
}

function DiscoveredTailscaleSection({
  offline,
  discovered,
  choose,
  onConnected,
}: {
  readonly offline: boolean;
  readonly discovered: ReturnType<typeof useMachineAssociations>["rows"];
  readonly choose: (id: string, value: string) => void;
  readonly onConnected: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const connect = useAtomCommand(connectSshEnvironment, { reportFailure: false });
  const [review, setReview] = useState<Candidate[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const inFlight = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (offline && !review) {
    return (
      <p
        role="status"
        className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
      >
        <T>
          Tailscale discovery and monitoring are currently unavailable. You can still connect
          manually below.
        </T>
      </p>
    );
  }
  if (discovered.length === 0 && !review) return null;

  const candidates = discovered.flatMap(({ device }) =>
    device.online && device.ssh
      ? [
          {
            id: device.id,
            name: device.name,
            host: device.ssh.host,
            username: device.ssh.username ?? "",
            port: String(device.ssh.port ?? 22),
          },
        ]
      : [],
  );

  function startReview(items: Candidate[]) {
    setSelected(items.map((i) => i.id));
    setErrors({});
    setReview(items);
  }

  async function connectCandidate(item: Candidate) {
    const target = parseManualDesktopSshTarget(item, m);
    const result = await connect({ target, label: item.name });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    choose(item.id, result.value);
    setErrors((old) => ({ ...old, [item.id]: "" }));
  }

  // Freeze reviewed destinations so live refreshes cannot swap approved SSH targets mid-flight.
  async function provision() {
    if (inFlight.current || !review) return;
    inFlight.current = true;
    const failed: Candidate[] = [];
    let succeededAny = false;
    for (const item of review) {
      if (!selected.includes(item.id)) continue;
      setBusy(item.name);
      try {
        await connectCandidate(item);
        succeededAny = true;
      } catch (error) {
        failed.push(item);
        setErrors((old) => ({
          ...old,
          [item.id]: formatDesktopSshConnectionError(error, m),
        }));
      }
    }
    setBusy("");
    inFlight.current = false;
    if (failed.length === 0) {
      setReview(null);
      if (succeededAny) onConnected();
    } else {
      setReview(failed);
      setSelected(failed.map((item) => item.id));
    }
  }

  if (review !== null) {
    return (
      <div className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-3.5">
        <div>
          <h3 className="text-sm font-medium text-foreground">
            <T>Review SSH accounts</T>
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            <T>
              Relay may install or start a server on selected machines and save the connections on
              this desktop.
            </T>
          </p>
        </div>
        <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background px-3">
          {review.map((c) => (
            <div key={c.id} className="py-2">
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  disabled={!!busy}
                  checked={selected.includes(c.id)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked ? [...selected, c.id] : selected.filter((n) => n !== c.id),
                    )
                  }
                />
                <span className="font-medium">{c.name}</span>
              </label>
              <p className="ms-5 text-xs text-muted-foreground">
                {c.username || gt`Default user`}@{c.host} · {gt`Port ${{ port: c.port }}`}
              </p>
              {errors[c.id] ? (
                <p role="alert" className="ms-5 mt-1 text-xs wrap-anywhere text-destructive">
                  {errors[c.id]}
                </p>
              ) : null}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button size="xs" variant="ghost" disabled={!!busy} onClick={() => setReview(null)}>
            <T>Back</T>
          </Button>
          <Button
            size="xs"
            disabled={!!busy || selected.length === 0}
            onClick={() => void provision()}
          >
            {busy
              ? gt`Connecting ${{ name: busy }}…`
              : gt`Connect selected (${{ count: selected.length }})`}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-foreground">
            {gt`Discovered on Tailscale (${{ count: discovered.length }})`}
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>Computers on your tailnet not yet connected on this desktop.</T>
          </p>
        </div>
        {candidates.length > 0 ? (
          <Button size="xs" variant="outline" onClick={() => startReview(candidates)}>
            {gt`Connect all online (${{ count: candidates.length }})`}
          </Button>
        ) : null}
      </div>
      <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-card/40">
        {discovered.map(({ device }) => {
          const candidate = candidates.find((item) => item.id === device.id);
          const subtitle = [
            device.os,
            device.source === "tailscale" && device.online ? "Tailscale" : null,
            device.online === false
              ? device.last_report
                ? gt`Last seen ${{ seen: device.last_report }}`
                : gt`Offline`
              : device.online === true
                ? gt`Online · Not connected`
                : null,
            device.dns ?? device.ssh?.host,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              key={device.id || device.name}
              className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="relative flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/60 text-muted-foreground">
                  {device.os?.toLowerCase().includes("mac") ? (
                    <LaptopIcon className="size-3.5" />
                  ) : (
                    <ServerIcon className="size-3.5" />
                  )}
                  <span
                    className={cn(
                      "absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-background",
                      device.online ? "bg-success" : "bg-muted-foreground/45",
                    )}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{device.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt`Monitor ${{ name: device.name }}`}
                  onClick={() => choose(device.id, monitorOnly)}
                >
                  <T>Monitor</T>
                </Button>
                {candidate ? (
                  <Button
                    size="xs"
                    variant="default"
                    aria-label={gt`Connect ${{ name: device.name }}`}
                    onClick={() => startReview([candidate])}
                  >
                    <T>Connect</T>
                  </Button>
                ) : (
                  <span className="px-1.5 text-xs text-muted-foreground">
                    <T>Offline</T>
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PairDeviceControl({
  primaryEnvironmentId,
  isPrimaryReachableRemotely,
  onPairingLinkCreated,
  onOpenLocalServerSettings,
  initialOpen,
}: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly isPrimaryReachableRemotely: boolean;
  readonly onPairingLinkCreated: (
    id: EnvironmentId,
    result: AuthPairingCredentialResult,
    watched: boolean,
  ) => void;
  readonly onOpenLocalServerSettings: () => void;
  readonly initialOpen?: boolean;
}) {
  const gt = useGT();
  const reported = useAtomValue(accessEnvironmentsAtom);
  const { environments: known } = useEnvironments();
  const linkable = reported
    .filter(({ online, canCreateLink }) => online && canCreateLink)
    .map((env) => {
      const pres = known.find((e) => e.environmentId === env.environmentId);
      return pres ? { ...env, label: settingsScopeEnvironmentLabel(pres, known) } : env;
    });

  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [pending, setPending] = useState(initialOpen);
  if (pending && linkable.length) {
    setPending(false);
    setSelectedId(
      linkable.find((e) => e.environmentId === primaryEnvironmentId)?.environmentId ??
        linkable[0]!.environmentId,
    );
  }
  const targetSession = useEnvironmentSessionState(selectedId);

  if (linkable.length === 0 && primaryEnvironmentId === null) return null;

  const needsReachabilityHint =
    window.desktopBridge !== undefined &&
    selectedId !== null &&
    selectedId === primaryEnvironmentId &&
    !isPrimaryReachableRemotely;

  const target = linkable.find((e) => e.environmentId === selectedId);
  const codeOnly =
    selectedId !== primaryEnvironmentId &&
    !known.find((e) => e.environmentId === selectedId)?.serverConfig?.directEndpoints?.length;

  return (
    <>
      {linkable.length <= 1 ? (
        <Button
          size="xs"
          variant="outline"
          disabled={linkable.length === 0}
          onClick={() => {
            const id = linkable[0]?.environmentId ?? primaryEnvironmentId;
            if (id) setSelectedId(id);
          }}
        >
          <LinkIcon className="size-3" />
          <T>Pair device</T>
        </Button>
      ) : (
        <Menu>
          <MenuTrigger
            render={
              <Button size="xs" variant="outline">
                <LinkIcon className="size-3" />
                <T>Pair device</T>
              </Button>
            }
          />
          <MenuPopup align="end">
            {linkable.map(({ environmentId, label, machine }) => (
              <MenuItem key={environmentId} onClick={() => setSelectedId(environmentId)}>
                <EnvironmentMachineIcon aria-hidden kind={machine} className="size-3.5" />
                <span dir={textDirection(label)}>{label}</span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}

      {selectedId !== null && target ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setSelectedId(null);
          }}
        >
          <DialogPopup className="max-w-md">
            <DialogHeader>
              <DialogTitle>
                <T>Pair a phone or browser</T>
              </DialogTitle>
              <DialogDescription>
                {codeOnly
                  ? gt`This machine has no advertised network address. Create a one-time code and enter it with the server address on your other device.`
                  : gt`Create a one-time pairing link and QR code for your phone or browser.`}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {needsReachabilityHint ? (
                <div className="space-y-2 rounded-lg border border-warning/35 bg-warning-surface p-3 text-xs text-warning-foreground">
                  <p className="font-medium">
                    <T>
                      This computer is only reachable locally. Turn on Tailscale HTTPS or Network
                      access so your phone can scan and connect.
                    </T>
                  </p>
                  <Button
                    size="xs"
                    variant="warning-outline"
                    onClick={() => {
                      setSelectedId(null);
                      onOpenLocalServerSettings();
                    }}
                  >
                    <T>Open connection settings</T>
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                  <span className="text-xs text-muted-foreground">{target.label}</span>
                  <CreatePairingLink
                    environmentId={selectedId}
                    delegatableScopes={delegatableScopes(targetSession.data)}
                    onPairingLinkCreated={(created, watched) => {
                      onPairingLinkCreated(selectedId, created, watched);
                      if (watched) setSelectedId(null);
                    }}
                  />
                </div>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setSelectedId(null)}>
                <T>Close</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function RemoteMachineRow({
  environment,
  machine,
  monitoringMatch,
  isPeerLinkHost,
  expanded,
  onToggleExpand,
  removingEnvironmentId,
  onSetEnabled,
  onSetPinned,
  onRemove,
  onAddRoute,
}: {
  readonly environment: EnvironmentPresentation;
  readonly machine: Machine | undefined;
  readonly monitoringMatch: ReactNode;
  readonly isPeerLinkHost: boolean;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly removingEnvironmentId: EnvironmentId | null;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly onRemove: (environment: EnvironmentPresentation) => void;
  readonly onAddRoute: (environment: EnvironmentPresentation) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [tab, setTab] = useState<"routes" | "links">("routes");
  const [renameOpen, setRenameOpen] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const environmentId = environment.environmentId;
  const unsupported = environment.connection.phase === "unsupported";
  const enabled = environment.entry.enabled && !unsupported;
  const isConnected = environment.connection.phase === "connected";
  const isRemoving = removingEnvironmentId === environmentId;
  const status = savedBackendStatus(environment, messages);
  const transportLabel = useEnvironmentTransportLabel(environment);
  const versionMismatch = resolveServerConfigVersionMismatch(environment.serverConfig, messages);
  const serverUpdateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const { diagnosis: currentDiagnosis, relayOnly } = useConnectionDiagnosis(environment);
  const diagnosis =
    serverUpdateState.status === "running" && serverUpdateState.stage === "resuming"
      ? null
      : currentDiagnosis;
  const blocked = unsupported && !hasSavedBearerRoute(environment.entry);
  const updateRequired = unsupported && environment.entry.serverUpdateRequired === true;
  const prepared = usePreparedConnection(environmentId);
  const discovery = useRelayEnvironmentDiscovery().environments.get(environmentId);
  const mcpUrl = environmentMcpUrl({
    entry: environment.entry,
    relayHttpBaseUrl: discovery?.environment.endpoint.httpBaseUrl,
    connectedTarget: isConnected && prepared._tag === "Some" ? prepared.value.target : null,
  });
  const { copyToClipboard: copyMcp } = useCopyMcpUrl();
  const traceId = environment.connection.traceId;
  const { copyToClipboard: copyTrace } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Trace ID copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy trace ID` }),
  });

  const hasAlerts = (machine?.alerts.length ?? 0) > 0;
  const pipTone = hasAlerts
    ? "bg-warning"
    : !enabled
      ? "bg-muted-foreground/45"
      : isConnected
        ? "bg-success"
        : environment.connection.phase === "error"
          ? "bg-destructive"
          : "bg-warning";

  return (
    <div>
      <div
        className="flex cursor-pointer items-center gap-3 px-3 py-3 transition-colors hover:bg-muted/35 sm:px-4"
        onClick={onToggleExpand}
      >
        <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-foreground">
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            className="size-4"
          />
          <span
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card",
              pipTone,
            )}
          />
        </span>

        <div className="min-w-0 flex-1 space-y-0.5">
          <span
            className="block truncate text-sm font-semibold text-foreground"
            dir={textDirection(environment.label)}
          >
            {environment.label}
          </span>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span className={diagnosis || status.tone === "error" ? "text-destructive" : undefined}>
              {diagnosis ? diagnosis.headline : status.text}
            </span>
            {isConnected ? <ActiveThreads environmentId={environmentId} /> : null}
            {versionMismatch || updateRequired ? (
              <span>
                · <T>Update available</T>
              </span>
            ) : null}
          </div>
        </div>

        <div
          className="flex shrink-0 items-center gap-2"
          onClick={(event) => event.stopPropagation()}
        >
          <SharedTooltipTrigger
            render={
              <Switch
                size="sm"
                checked={enabled}
                disabled={isRemoving || blocked}
                aria-label={
                  enabled
                    ? gt`Switch off ${{ label: environment.label }}`
                    : gt`Switch on ${{ label: environment.label }}`
                }
                onCheckedChange={(checked) => onSetEnabled(environmentId, checked)}
              />
            }
            label={
              enabled
                ? gt`Auto-connect enabled. turn off to disconnect`
                : gt`Auto-connect off. turn on to connect`
            }
          />
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? gt`Collapse ${{ label: environment.label }}`
                : gt`Inspect ${{ label: environment.label }}`
            }
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            onClick={onToggleExpand}
          >
            <ChevronRightIcon
              className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
            />
          </button>
        </div>
      </div>

      {machine ? <MachineInlineAlerts machine={machine} environmentId={environmentId} /> : null}

      {expanded ? (
        <div className="border-t border-border/50 bg-muted/25">
          <div className="flex items-center gap-1 border-b border-border/50 px-3 sm:px-4">
            <button
              type="button"
              aria-pressed={tab === "routes"}
              className={cn(
                "-mb-px border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                tab === "routes"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setTab("routes")}
            >
              <T>Connection</T>
            </button>
            {isPeerLinkHost ? (
              <button
                type="button"
                aria-pressed={tab === "links"}
                className={cn(
                  "-mb-px border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                  tab === "links"
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setTab("links")}
              >
                <AgentLinksCountLabel environmentId={environmentId} />
              </button>
            ) : null}
          </div>

          <div className="space-y-3 px-3 py-3 sm:px-4">
            {tab === "routes" || !isPeerLinkHost ? (
              <>
                {diagnosis ? (
                  <ConnectionDiagnosisPanel
                    diagnosis={diagnosis}
                    hostLabel={environment.label}
                    onRetry={() => void retryNow(environmentId)}
                    reloadsToRetry={environment.connection.signInMissing === true}
                    onAddRoute={relayOnly ? () => onAddRoute(environment) : null}
                  />
                ) : null}
                {versionMismatch || updateRequired || serverUpdateState.status !== "idle" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/70 px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-foreground">
                        <T>Server update</T>
                      </p>
                      <p className="text-muted-foreground">
                        {serverUpdateState.status !== "idle" ? (
                          <ServerUpdateProgress state={serverUpdateState} />
                        ) : versionMismatch ? (
                          gt`Version ${{ version: versionMismatch.clientVersion }} available`
                        ) : null}
                      </p>
                    </div>
                    {updateRequired && serverUpdateState.status !== "running" ? (
                      <OutdatedServerUpdateAction
                        environmentId={environmentId}
                        serverLabel={environment.label}
                        fromVersion={environment.serverConfig?.environment.serverVersion}
                        targetVersion={APP_VERSION}
                        switchedOn={environment.entry.enabled}
                        label={
                          serverUpdateState.status === "failed" ? gt`Retry update` : gt`Update`
                        }
                      />
                    ) : versionMismatch && serverUpdateState.status !== "running" ? (
                      <ServerUpdateAction
                        size="xs"
                        environmentId={environmentId}
                        serverLabel={environment.label}
                        selfUpdate={resolveServerSelfUpdateCapability(environment.serverConfig)}
                        installation={
                          environment.serverConfig?.environment.capabilities.serverInstallation
                        }
                        desktopAppUpdate={supportsDesktopAppUpdate(environment.serverConfig)}
                        targetVersion={versionMismatch.clientVersion}
                        label={
                          serverUpdateState.status === "failed" ? gt`Retry update` : gt`Update`
                        }
                      />
                    ) : null}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <div className="space-y-1">
                    <p>{transportLabel}</p>
                    <MachineTelemetrySubtext machine={machine} />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button size="xs" variant="ghost-muted" onClick={() => setRenameOpen(true)}>
                      <PencilIcon className="size-3" />
                      <T>Rename</T>
                    </Button>
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt`More actions for ${{ label: environment.label }}`}
                          >
                            <EllipsisIcon className="size-3.5" />
                          </Button>
                        }
                      />
                      <MenuPopup align="end">
                        <MenuItem onClick={() => openUseInAnotherApp(environmentId)}>
                          <T>Use in another app (MCP)</T>
                        </MenuItem>
                        <MenuItem onClick={() => onSetPinned(environmentId, !environment.pinned)}>
                          {environment.pinned ? <T>Unpin</T> : <T>Pin</T>}
                        </MenuItem>
                        <MenuItem onClick={() => setPermissionsOpen((o) => !o)}>
                          <T>Permissions</T>
                        </MenuItem>
                        {mcpUrl ? (
                          <MenuItem onClick={() => copyMcp(mcpUrl, { url: mcpUrl })}>
                            <T>Copy MCP URL</T>
                          </MenuItem>
                        ) : null}
                        {traceId ? (
                          <MenuItem onClick={() => copyTrace(traceId)}>
                            <T>Copy trace ID</T>
                          </MenuItem>
                        ) : null}
                        <EnvironmentIconMenu
                          environmentId={environmentId}
                          serverConfig={environment.serverConfig}
                        />
                        <MenuSeparator />
                        <MenuItem variant="destructive" onClick={() => onRemove(environment)}>
                          {isRemoving ? gt`Removing…` : gt`Remove from this device…`}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                </div>

                {permissionsOpen ? (
                  <div className="rounded-lg border border-border/60 bg-background/70 px-3 py-2">
                    <SessionPermissions environmentId={environmentId} connected={isConnected} />
                  </div>
                ) : null}
              </>
            ) : (
              <MachineAgentLinksTab environment={environment} />
            )}
          </div>
          {tab === "routes" || !isPeerLinkHost ? (
            <div className="border-t border-border/50">
              <PageFold
                title={gt`Advanced`}
                inMachine
                summary={gt`Routes and version`}
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
              >
                <div className="px-3 pb-2 sm:px-4">
                  <EnvironmentRoutesList
                    environment={environment}
                    onAddRoute={() => onAddRoute(environment)}
                  />
                </div>
                {monitoringMatch}
                {environment.serverConfig?.environment.serverVersion ? (
                  <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                    {gt`Version ${{ version: environment.serverConfig.environment.serverVersion }}`}
                  </p>
                ) : null}
              </PageFold>
            </div>
          ) : null}
        </div>
      ) : null}

      <RenameEnvironmentDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={{
          environmentId,
          label: environment.label,
          serverConfig: isConnected ? environment.serverConfig : null,
        }}
      />
    </div>
  );
}

export type MachinesUnifiedViewProps = {
  readonly view: "map" | "list";
  readonly roomForMap: boolean;
  readonly onViewChange: (view: "map" | "list") => void;
  readonly primaryEnvironment: EnvironmentPresentation | null;
  readonly listedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly serverUpdatesAction: ReactNode;
  readonly renderAddMachineDialog: (props: {
    readonly discoveredSection: ReactNode;
    readonly trigger: ReactElement;
  }) => ReactNode;
  readonly topologyView: ReactNode;
  readonly localServerContent: ReactNode;
  readonly localServerAdvanced: ReactNode;
  readonly localServerTitleAction?: ReactNode;
  readonly isPrimaryReachableRemotely: boolean;
  readonly localSharing: Omit<PairingLinkSharing, "credentials" | "newestLinkId">;
  readonly removingEnvironmentId: EnvironmentId | null;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly onRemove: (environment: EnvironmentPresentation) => void;
  readonly onAddRoute: (environment: EnvironmentPresentation) => void;
  readonly closeAddDialog: () => void;
  readonly initialHashTarget?: string;
  readonly routingAndSharing: ReactNode;
};

export function MachinesUnifiedView({
  view,
  roomForMap,
  onViewChange,
  primaryEnvironment,
  listedEnvironments,
  serverUpdatesAction,
  renderAddMachineDialog,
  topologyView,
  localServerContent,
  localServerAdvanced,
  localServerTitleAction,
  isPrimaryReachableRemotely,
  localSharing,
  removingEnvironmentId,
  onSetEnabled,
  onSetPinned,
  onRemove,
  onAddRoute,
  closeAddDialog,
  initialHashTarget = "",
  routingAndSharing,
}: MachinesUnifiedViewProps) {
  const gt = useGT();
  const { fleet: reportedFleet, offline } = useMachineFeed();
  const { isDismissed, restoreAll } = useDismissedAlerts();
  const fleet =
    reportedFleet?.map((device) => ({
      ...device,
      alerts: device.alerts.filter((alert) => !isDismissed(device, alert)),
    })) ?? null;
  // Dismissing a machine's last alert must not take its row away.
  const alertedIds = new Set(
    reportedFleet?.filter((device) => device.alerts.length > 0).map((device) => device.id),
  );
  const { environments, isReady } = useEnvironments();
  const peerLinkHosts = usePeerLinkHosts();
  const { rows: associated, choose, pins } = useMachineAssociations(fleet);
  const desktopBridge = window.desktopBridge;

  const peerLinkHostIds = new Set(peerLinkHosts.map((h) => h.environmentId));
  const [credentials, setCredentials] = useState(
    () => new Map<EnvironmentId, Map<string, string>>(),
  );
  const [newestLink, setNewestLink] = useState<{
    environmentId: EnvironmentId;
    linkId: string;
  } | null>(null);
  const [approvalId, setApprovalId] = useState<EnvironmentId | null>(null);
  const reported = useAtomValue(accessEnvironmentsAtom);
  const approval = reported.find((e) => e.environmentId === approvalId);
  const primaryId = primaryEnvironment?.environmentId ?? null;
  const localDisabled = desktopBridge !== undefined && isLocalEnvironmentDisabled();

  const [expandedIds, setExpandedIds] = useState(() => new Set(localDisabled ? ["primary"] : []));
  const [primaryTab, setPrimaryTab] = useState<"server" | "links">("server");
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(() => new Set());
  const setSectionOpen = (section: string, open: boolean) =>
    setOpenSections((previous) => {
      const next = new Set(previous);
      if (open) next.add(section);
      else next.delete(section);
      return next;
    });
  // A device waiting for approval must not wait behind a closed section.
  const waiting = reported.reduce((n, e) => n + (e.lists?.connectDeviceRequests.length ?? 0), 0);
  const [seenWaiting, setSeenWaiting] = useState(0);
  if (seenWaiting !== waiting) {
    setSeenWaiting(waiting);
    if (waiting > seenWaiting) setSectionOpen("clients", true);
  }
  const [lastTarget, setLastTarget] = useState("");
  if (lastTarget !== initialHashTarget) {
    setLastTarget(initialHashTarget);
    const section = sectionOfHashTarget(initialHashTarget);
    if (section !== null) setSectionOpen(section, true);
    if (
      LOCAL_SERVER_HASH_TARGETS.has(initialHashTarget) ||
      initialHashTarget === "linked-environments"
    ) {
      setExpandedIds(new Set(expandedIds).add("primary"));
      setPrimaryTab(initialHashTarget === "linked-environments" ? "links" : "server");
    }
  }
  const toggleExpanded = (key: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const machineByEnvId = new Map<EnvironmentId, { machine: Machine; choice: string | undefined }>();
  for (const row of associated) {
    if (row.saved) {
      machineByEnvId.set(row.saved.environmentId, { machine: row.device, choice: row.choice });
    }
  }

  const matchPicker = (device: Machine, choice: string | undefined, ambiguous = false) => (
    <select
      aria-label={gt`Environment for ${{ name: device.name }}`}
      className="max-w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
      value={choice ?? ""}
      onChange={(e) => {
        choose(device.id, e.target.value);
        // The row moves there, so keep it in view.
        if (e.target.value === monitorOnly) setSectionOpen("monitored", true);
      }}
    >
      <option value="">{ambiguous ? gt`Choose a match…` : gt`Automatic`}</option>
      <option value={monitorOnly}>{gt`Monitor only`}</option>
      {environments.map((env) => (
        <option
          key={env.environmentId}
          value={env.environmentId}
          disabled={env.environmentId !== choice && Object.values(pins).includes(env.environmentId)}
        >
          {env.label} · {env.environmentId.slice(0, 8)}
        </option>
      ))}
    </select>
  );
  const monitoringMatch = (device: Machine, choice: string) => (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs sm:px-4">
      <span>{gt`Health readings come from ${{ name: device.name }}`}</span>
      {matchPicker(device, choice)}
    </div>
  );
  const primaryMachine = primaryId ? machineByEnvId.get(primaryId)?.machine : undefined;

  const sortedRemote = [...listedEnvironments].sort((a, b) => {
    const ua = machineUrgency(machineByEnvId.get(a.environmentId)?.machine);
    const ub = machineUrgency(machineByEnvId.get(b.environmentId)?.machine);
    if (ua !== ub) return ub - ua;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return 0;
  });

  const extraMonitoredRows = isReady
    ? associated
        .filter(
          ({ saved, ambiguous, choice, device }) =>
            !saved &&
            (ambiguous ||
              choice === monitorOnly ||
              alertedIds.has(device.id) ||
              isMonitoredHubServer(device)),
        )
        .sort((a, b) => machineUrgency(b.device) - machineUrgency(a.device))
    : [];
  const needsAttention = ({ device, ambiguous }: (typeof extraMonitoredRows)[number]) =>
    ambiguous || alertedIds.has(device.id);
  const attentionRows = extraMonitoredRows.filter(needsAttention);
  const healthyRows = extraMonitoredRows.filter((row) => !needsAttention(row));
  const healthyOffline = healthyRows.filter(({ device }) => !device.online).length;
  const extraMonitoredIds = new Set(extraMonitoredRows.map(({ device }) => device.id));

  const discoveredUnconnected = isReady
    ? associated.filter(
        ({ saved, ambiguous, choice, device }) =>
          !saved && !ambiguous && choice !== monitorOnly && !extraMonitoredIds.has(device.id),
      )
    : [];
  const discoveredOnlineCount = discoveredUnconnected.filter(({ device }) => device.online).length;

  const countAlerts = (machines: readonly Machine[] | null) =>
    (machines ?? []).reduce((sum, d) => sum + d.alerts.length, 0);
  const totalAlerts = countAlerts(fleet);
  const dismissedAlerts = countAlerts(reportedFleet) - totalAlerts;

  const primaryExpanded = expandedIds.has("primary");
  const primaryIsPeerHost = primaryId !== null && peerLinkHostIds.has(primaryId);

  const monitoredRow = ({ device, choice, ambiguous }: (typeof extraMonitoredRows)[number]) => {
    const rowKey = `monitored:${device.id || device.name}`;
    const inlinePicker = ambiguous || choice === monitorOnly;
    const monitoredExpanded = expandedIds.has(rowKey);
    return (
      <div key={device.id || device.name}>
        <div
          className={cn(
            "flex flex-wrap items-center gap-3 px-3 py-3 sm:px-4",
            !inlinePicker && "cursor-pointer transition-colors hover:bg-muted/35",
          )}
          onClick={inlinePicker ? undefined : () => toggleExpanded(rowKey)}
        >
          <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-muted-foreground">
            <ServerIcon className="size-4" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card",
                device.alerts.length > 0
                  ? "bg-warning"
                  : device.online
                    ? "bg-success"
                    : "bg-muted-foreground/45",
              )}
            />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <span className="block truncate text-sm font-semibold text-foreground">
              {device.name}
            </span>
            <p className="text-xs text-muted-foreground">
              {device.online
                ? gt`Monitored`
                : device.last_report
                  ? gt`Offline · Last seen ${{ seen: device.last_report }}`
                  : gt`Offline`}
            </p>
            {ambiguous ? (
              <p className="text-xs text-warning-foreground">
                <T>Address matches multiple saved environments. Choose a match or Monitor only.</T>
              </p>
            ) : null}
          </div>
          <div
            className="flex min-w-0 items-center gap-2"
            onClick={(event) => event.stopPropagation()}
          >
            {inlinePicker ? (
              matchPicker(device, choice, ambiguous)
            ) : (
              <button
                type="button"
                aria-expanded={monitoredExpanded}
                aria-label={
                  monitoredExpanded
                    ? gt`Collapse ${{ name: device.name }}`
                    : gt`Inspect ${{ name: device.name }}`
                }
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                onClick={() => toggleExpanded(rowKey)}
              >
                <ChevronRightIcon
                  className={cn("size-3.5 transition-transform", monitoredExpanded && "rotate-90")}
                />
              </button>
            )}
          </div>
        </div>
        <MachineInlineAlerts machine={device} />
        {!inlinePicker && monitoredExpanded ? (
          <div className="border-t border-border/50 bg-muted/25 px-3 py-2 text-xs text-muted-foreground sm:px-4">
            {device.description ? <p className="pb-2">{device.description}</p> : null}
            <MachineTelemetrySubtext machine={device} />
            <div className="flex flex-wrap items-center justify-between gap-2 py-1">
              <span>
                <T>Same computer as</T>
              </span>
              {matchPicker(device, choice, false)}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const addMachineTrigger = (
    <Button size="xs" variant="default" aria-label={gt`Add machine`}>
      <PlusIcon className="size-3" />
      <span>
        <T>Add machine</T>
      </span>
      {discoveredOnlineCount > 0 ? (
        <span
          className="inline-flex min-w-4 items-center justify-center rounded-full bg-primary-foreground/20 px-1 text-2xs font-semibold"
          aria-hidden
        >
          {discoveredOnlineCount}
        </span>
      ) : null}
    </Button>
  );

  const discoveredSection = desktopBridge ? (
    <DiscoveredTailscaleSection
      offline={offline}
      discovered={discoveredUnconnected}
      choose={choose}
      onConnected={closeAddDialog}
    />
  ) : null;

  return (
    <SettingsSearchTarget id="remote-environments" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-base font-semibold text-foreground">
            <T>Machines</T>
          </h2>
          {totalAlerts > 0 ? (
            <span className="text-xs text-warning-foreground">
              {totalAlerts === 1 ? gt`1 alert` : gt`${{ count: totalAlerts }} alerts`}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {serverUpdatesAction}
          <PairDeviceControl
            primaryEnvironmentId={primaryId}
            isPrimaryReachableRemotely={isPrimaryReachableRemotely}
            onPairingLinkCreated={(id, link, watched) => {
              setCredentials((previous) =>
                new Map(previous).set(id, new Map(previous.get(id)).set(link.id, link.credential)),
              );
              if (watched) {
                setNewestLink({ environmentId: id, linkId: link.id });
                setSectionOpen("clients", true);
              }
            }}
            onOpenLocalServerSettings={() => {
              onViewChange("list");
              setExpandedIds((prev) => new Set(prev).add("primary"));
              setPrimaryTab("server");
            }}
            initialOpen={initialHashTarget === "create-pairing-link"}
          />
          {renderAddMachineDialog({ discoveredSection, trigger: addMachineTrigger })}
          {roomForMap || dismissedAlerts > 0 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`More machine options`}
                  >
                    <EllipsisIcon className="size-3.5" />
                  </Button>
                }
              />
              <MenuPopup align="end">
                {roomForMap ? (
                  <MenuItem onClick={() => onViewChange(view === "map" ? "list" : "map")}>
                    {view === "map" ? <T>Show as list</T> : <T>Show topology</T>}
                  </MenuItem>
                ) : null}
                {dismissedAlerts > 0 ? (
                  <MenuItem onClick={restoreAll}>
                    {dismissedAlerts === 1
                      ? gt`Show 1 dismissed alert`
                      : gt`Show ${{ count: dismissedAlerts }} dismissed alerts`}
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </div>

      {view === "map" ? (
        <SettingsGroup>{topologyView}</SettingsGroup>
      ) : (
        <SettingsGroup>
          {primaryEnvironment || localDisabled ? (
            <SettingsSearchTarget id="connections-environment">
              <div
                className="flex cursor-pointer items-center gap-3 px-3 py-3 transition-colors hover:bg-muted/35 sm:px-4"
                onClick={() => toggleExpanded("primary")}
              >
                <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-foreground">
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={
                      primaryEnvironment?.serverConfig
                        ? resolveEnvironmentMachineKind(primaryEnvironment.serverConfig)
                        : "desktop"
                    }
                    className="size-4"
                  />
                  <span
                    className={cn(
                      "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card",
                      localDisabled
                        ? "bg-muted-foreground/45"
                        : (primaryMachine?.alerts.length ?? 0) > 0
                          ? "bg-warning"
                          : "bg-success",
                    )}
                  />
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="block truncate text-sm font-semibold text-foreground">
                    {primaryEnvironment?.label ?? gt`Local server`}
                  </span>
                  <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                    <span>
                      <T>This device</T>
                    </span>
                    {localDisabled ? (
                      <span>
                        · <T>Local server off. Open to turn it back on.</T>
                      </span>
                    ) : primaryId ? (
                      <ActiveThreads environmentId={primaryId} />
                    ) : null}
                  </div>
                </div>
                <div
                  className="flex shrink-0 items-center gap-1.5"
                  onClick={(event) => event.stopPropagation()}
                >
                  {localServerTitleAction}
                  <button
                    type="button"
                    aria-expanded={primaryExpanded}
                    aria-label={
                      primaryExpanded ? gt`Collapse this device` : gt`Inspect this device`
                    }
                    className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    onClick={() => toggleExpanded("primary")}
                  >
                    <ChevronRightIcon
                      className={cn(
                        "size-3.5 transition-transform",
                        primaryExpanded && "rotate-90",
                      )}
                    />
                  </button>
                </div>
              </div>

              {primaryMachine ? (
                <MachineInlineAlerts
                  machine={primaryMachine}
                  environmentId={primaryId ?? undefined}
                />
              ) : null}

              {primaryExpanded ? (
                <div className="border-t border-border/50 bg-muted/25">
                  <div className="flex items-center gap-1 border-b border-border/50 px-3 sm:px-4">
                    <button
                      type="button"
                      aria-pressed={primaryTab === "server"}
                      className={cn(
                        "-mb-px border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                        primaryTab === "server"
                          ? "border-primary text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => setPrimaryTab("server")}
                    >
                      <T>Connection</T>
                    </button>
                    {primaryIsPeerHost && primaryEnvironment ? (
                      <button
                        type="button"
                        aria-pressed={primaryTab === "links"}
                        className={cn(
                          "-mb-px border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
                          primaryTab === "links"
                            ? "border-primary text-foreground"
                            : "border-transparent text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => setPrimaryTab("links")}
                      >
                        <AgentLinksCountLabel environmentId={primaryEnvironment.environmentId} />
                      </button>
                    ) : null}
                  </div>
                  {primaryTab === "server" || !primaryIsPeerHost ? (
                    <div className="divide-y divide-border/50">
                      {localServerContent}
                      <PageFold
                        title={gt`Advanced`}
                        inMachine
                        summary={gt`Addresses, version and permissions`}
                        open={openSections.has("primary-advanced")}
                        onOpenChange={(open) => setSectionOpen("primary-advanced", open)}
                      >
                        {localServerAdvanced}
                        {primaryMachine && primaryId ? (
                          <>
                            <div className="px-3 py-2.5 sm:px-4">
                              <MachineTelemetrySubtext machine={primaryMachine} />
                            </div>
                            {monitoringMatch(primaryMachine, primaryId)}
                          </>
                        ) : null}
                      </PageFold>
                    </div>
                  ) : primaryEnvironment ? (
                    <div className="px-3 py-3 sm:px-4">
                      <MachineAgentLinksTab environment={primaryEnvironment} isSearchTarget />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </SettingsSearchTarget>
          ) : null}

          {attentionRows.map(monitoredRow)}
          {sortedRemote.map((environment) => {
            const match = machineByEnvId.get(environment.environmentId);
            return (
              <RemoteMachineRow
                key={environment.environmentId}
                environment={environment}
                machine={match?.machine}
                monitoringMatch={
                  match && monitoringMatch(match.machine, match.choice ?? environment.environmentId)
                }
                isPeerLinkHost={peerLinkHostIds.has(environment.environmentId)}
                expanded={expandedIds.has(environment.environmentId)}
                onToggleExpand={() => toggleExpanded(environment.environmentId)}
                removingEnvironmentId={removingEnvironmentId}
                onSetEnabled={onSetEnabled}
                onSetPinned={onSetPinned}
                onRemove={onRemove}
                onAddRoute={onAddRoute}
              />
            );
          })}

          {healthyRows.length > 0 ? (
            <PageFold
              title={gt`Monitored servers`}
              summary={
                healthyOffline === 0
                  ? gt`${{ count: healthyRows.length }} online`
                  : gt`${{ count: healthyRows.length - healthyOffline }} online · ${{ offline: healthyOffline }} offline`
              }
              open={openSections.has("monitored")}
              onOpenChange={(open) => setSectionOpen("monitored", open)}
            >
              {healthyRows.map(monitoredRow)}
            </PageFold>
          ) : null}
        </SettingsGroup>
      )}

      <SettingsGroup>
        <PageFold
          title={gt`Paired devices`}
          summary={gt`Phones, browsers and pairing links`}
          open={openSections.has("clients")}
          onOpenChange={(open) => setSectionOpen("clients", open)}
        >
          <AccessClientsSettings
            environmentId={null}
            newestLinkId={newestLink?.linkId ?? null}
            onOpenRequest={setApprovalId}
            sharingOf={(id) => {
              const remote = environments.find((e) => e.environmentId === id)?.serverConfig
                ?.directEndpoints;
              const endpointUrl = (remote?.find((e) => e.kind === "tailnet") ?? remote?.[0])
                ?.httpBaseUrl;
              return {
                ...(id === primaryId
                  ? localSharing
                  : {
                      servedByEnvironment: false,
                      endpointUrl,
                      endpoints: [],
                      defaultEndpointKey: null,
                      canEnableNetworkAccess: false,
                    }),
                newestLinkId: newestLink?.environmentId === id ? newestLink.linkId : null,
                credentials: credentials.get(id) ?? new Map(),
              };
            }}
          />
          {approval?.lists && approval.lists.connectDeviceRequests.length > 0 ? (
            <ConnectDeviceApprovalSettings
              environmentId={approval.environmentId}
              requests={approval.lists.connectDeviceRequests}
              canWrite={approval.canWrite}
            />
          ) : null}
        </PageFold>
        {desktopBridge ? (
          <HubSettingsSection initialOpen={initialHashTarget === "relay-hub"} />
        ) : null}
        <PageFold
          title={gt`Routing & sharing`}
          summary={gt`Where new threads run, and what other devices can open`}
          open={openSections.has("routing")}
          onOpenChange={(open) => setSectionOpen("routing", open)}
        >
          {routingAndSharing}
        </PageFold>
      </SettingsGroup>
    </SettingsSearchTarget>
  );
}
