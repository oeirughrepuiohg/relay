import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useMessages } from "gt-react";
import { connectSshEnvironment } from "~/connection/onboarding";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { usePeerLinkHosts } from "~/state/peerLinks";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogDescription,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Investigate, useMachineAssociations, useMachineFeed } from "../sidebar/RelayMachines";
import { monitorOnly } from "../sidebar/machineAssociations";
import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";
import {
  parseManualDesktopSshTarget,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";

type Candidate = { id: string; name: string; host: string; username: string; port: string };
type Props = { setEnabled: (id: EnvironmentId, enabled: boolean) => Promise<void> };

export function MachineConnections({ setEnabled }: Props) {
  const { fleet, offline } = useMachineFeed();
  const { environments, isReady } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const sources = usePeerLinkHosts();
  const connect = useAtomCommand(connectSshEnvironment, { reportFailure: false });
  const [link, setLink] = useState<{ source: EnvironmentId; targets: EnvironmentId[] } | null>(
    null,
  );
  const [review, setReview] = useState<Candidate[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const inFlight = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { rows: associated, choose, pins } = useMachineAssociations(fleet);
  const m = useMessages();
  if (offline)
    return (
      <p role="status" className="py-2 text-sm text-muted-foreground">
        Monitoring unavailable. Saved connections are still available below.
      </p>
    );
  if (!fleet?.length || !isReady) return null;
  const rows = associated.map(({ device, saved, choice, ambiguous }) => {
    const ssh = device.ssh;
    const candidate =
      !saved && !choice && !ambiguous && device.online && ssh && window.desktopBridge
        ? {
            id: device.id,
            name: device.name,
            host: ssh.host,
            username: ssh.username ?? "",
            port: String(ssh.port ?? 22),
          }
        : null;
    return { device, saved, candidate, choice, ambiguous };
  });
  const available = rows.flatMap((row) => (row.candidate ? [row.candidate] : []));
  const targets = rows.flatMap((row) =>
    row.saved?.connection.phase === "connected" ? [row.saved.environmentId] : [],
  );
  function open(items: Candidate[]) {
    setSelected(items.map((i) => i.name));
    setReview(items);
  }
  // Freeze the reviewed destinations. A live feed refresh must never change an approved target.
  async function provision() {
    if (inFlight.current || !review) return;
    inFlight.current = true;
    const failed: Candidate[] = [];
    try {
      for (const item of review) {
        if (!selected.includes(item.name)) continue;
        setBusy(item.name);
        try {
          const target = parseManualDesktopSshTarget(item, m);
          const result = await connect({ target, label: item.name });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          choose(item.id, result.value);
          setErrors((old) => ({ ...old, [item.name]: "" }));
        } catch (error) {
          failed.push(item);
          setErrors((old) => ({ ...old, [item.name]: formatDesktopSshConnectionError(error, m) }));
        }
      }
      setReview(failed.length ? failed : null);
      setSelected(failed.map((item) => item.name));
    } finally {
      setBusy("");
      inFlight.current = false;
    }
  }
  return (
    <div className="space-y-3 pb-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="me-auto text-xs text-muted-foreground">
          {fleet.filter((d) => d.online).length} of {fleet.length} online · {targets.length}{" "}
          connected
        </span>
        {available.length > 0 && (
          <Button size="xs" variant="outline" onClick={() => open(available)}>
            Connect all
          </Button>
        )}
      </div>
      <div className="divide-y divide-border rounded-xl border border-border px-3">
        {rows.map(({ device: d, saved, candidate, choice, ambiguous }) => {
          const local = saved && saved.environmentId === primary;
          const source = sources.find((s) => s.environmentId === saved?.environmentId);
          const others = targets.filter((id) => id !== source?.environmentId);
          return (
            <div key={d.id || d.name} className="space-y-1 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span
                      className={
                        d.online
                          ? "size-2 rounded-full bg-emerald-500"
                          : "size-2 rounded-full bg-muted-foreground"
                      }
                    />
                    <span className="wrap-anywhere">{d.name}</span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {d.online == null ? "Unknown" : d.online ? "Online" : "Offline"} ·{" "}
                      {local
                        ? "This device"
                        : saved
                          ? !saved.entry.enabled
                            ? "Paused"
                            : saved.connection.phase.charAt(0).toUpperCase() +
                              saved.connection.phase.slice(1)
                          : choice === monitorOnly
                            ? "Monitor only"
                            : d.source === "tailscale"
                              ? "Not connected"
                              : "Monitored"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {[
                      d.os,
                      d.ram != null ? d.ram + " GB RAM" : null,
                      d.disk ? d.disk.used + "% disk used" : null,
                      d.source === "tailscale"
                        ? d.last_report
                          ? "Last seen " + d.last_report
                          : "Tailscale"
                        : d.last_report,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                {candidate && (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={"Connect " + d.name}
                    onClick={() => open([candidate])}
                  >
                    Connect
                  </Button>
                )}
                {source && others.length > 0 && (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={"Link agents from " + d.name}
                    onClick={() => setLink({ source: source.environmentId, targets: others })}
                  >
                    Link agents
                  </Button>
                )}
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                Environment
                <select
                  aria-label={"Environment for " + d.name}
                  className="min-w-0 max-w-full rounded border border-border bg-background px-1 py-0.5 text-foreground"
                  value={choice ?? saved?.environmentId ?? ""}
                  onChange={(e) => choose(d.id, e.target.value)}
                >
                  <option value="">{ambiguous ? "Choose a match…" : "Automatic"}</option>
                  <option value={monitorOnly}>Monitor only</option>
                  {choice && choice !== monitorOnly && !saved && (
                    <option disabled value={choice}>
                      Saved environment unavailable
                    </option>
                  )}
                  {environments.map((e) => (
                    <option
                      key={e.environmentId}
                      value={e.environmentId}
                      disabled={
                        e.environmentId !== choice && Object.values(pins).includes(e.environmentId)
                      }
                    >
                      {e.label} · {e.environmentId.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              {ambiguous && (
                <p className="text-xs text-warning-foreground">
                  Check the saved environment before connecting. Choose Monitor only to leave it
                  unpaired.
                </p>
              )}
              {saved &&
                !local &&
                saved.entry.target._tag !== "PrimaryConnectionTarget" &&
                !saved.entry.unsupportedReason && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={saved.entry.enabled}
                      onChange={(e) => void setEnabled(saved.environmentId, e.target.checked)}
                    />
                    Automatically connect to {saved.label}
                  </label>
                )}
              {d.alerts.map((a) => (
                <div key={a.key} className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={
                      a.level === "critical"
                        ? "wrap-anywhere text-destructive"
                        : "wrap-anywhere text-warning-foreground"
                    }
                  >
                    {a.message}
                  </span>
                  <Investigate
                    machine={d.name}
                    issue={a.message}
                    environmentId={saved?.environmentId}
                    details={{
                      disk: d.disk,
                      load: d.load,
                      reported: d.last_report,
                      since: a.since,
                    }}
                  />
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        Auto-connect keeps a saved connection active on this desktop. Turning it off disconnects it.
        Link agents to grant access between connected machines, including the option to link back.
      </p>
      {link && (
        <LinkSeveralEnvironmentsDialog
          open
          environmentId={link.source}
          preset={link.targets}
          presetOnly
          onOpenChange={(v) => {
            if (!v) setLink(null);
          }}
        />
      )}
      <Dialog
        open={review !== null}
        onOpenChange={(v) => {
          if (!v && !inFlight.current) setReview(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Connect machines</DialogTitle>
            <DialogDescription>
              Review each SSH account. Relay may install or start a server on selected machines and
              save the connections on this desktop. Agent access is granted separately.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {review?.map((c) => (
              <div key={c.name} className="py-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    disabled={!!busy}
                    checked={selected.includes(c.name)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, c.name]
                          : selected.filter((n) => n !== c.name),
                      )
                    }
                  />
                  {c.name}
                </label>
                <p className="ms-5 text-xs text-muted-foreground">
                  {c.username || "Default user"}@{c.host} · Port {c.port}
                </p>
                {errors[c.name] && (
                  <p role="alert" className="text-xs wrap-anywhere text-destructive">
                    {errors[c.name]}
                  </p>
                )}
              </div>
            ))}
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" disabled={!!busy} onClick={() => setReview(null)}>
              Cancel
            </Button>
            <Button disabled={!!busy || !selected.length} onClick={() => void provision()}>
              {busy ? "Connecting " + busy + "…" : "Connect selected (" + selected.length + ")"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
