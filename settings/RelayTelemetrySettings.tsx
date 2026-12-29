import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { primaryTelemetryLockAtom, telemetryFleet } from "~/lib/telemetryFleet";
import { TIERS, TIER_LABELS, type TelemetryHost } from "~/lib/telemetryFleet.logic";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useHostNote } from "./TelemetrySettings";

/** A remote computer keeps its own telemetry setting; Relay only shows or changes it when asked. */
function RemoteHostRow({ host }: { readonly host: TelemetryHost }) {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const setTier = useAtomCommand(serverEnvironment.setTelemetryTier, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tier: TelemetryTier = host.status?.effectiveTier ?? host.choice?.tier ?? "off";
  const editable = host.state === "editable" && host.status !== undefined;

  const change = async (next: TelemetryTier) => {
    if (next === tier || pending) return;
    setPending(true);
    setError(null);
    const result = await setTier({
      environmentId: host.environmentId,
      input: { tier: next, ...(next === "off" ? {} : { raise: true }) },
    });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (failure.message || gt`Could not change telemetry level.`)
          : gt`Could not change telemetry level.`,
      );
    }
  };

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-0.5">
      <span className="min-w-0 flex-1 truncate text-foreground">{host.label}</span>
      {editable ? (
        <div className="w-28 shrink-0">
          <Select
            value={tier}
            disabled={pending}
            onValueChange={(value) => {
              if (value === "off" || value === "minimal" || value === "full") void change(value);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full min-w-0"
              aria-label={gt`Telemetry level for ${{ host: host.label }}`}
            >
              <SelectValue>{m(TIER_LABELS[tier])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {TIERS.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {m(TIER_LABELS[candidate])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : (
        <span className="shrink-0 text-muted-foreground">
          {note(host) ?? m(TIER_LABELS[tier])}
        </span>
      )}
      {error === null ? null : (
        <p role="alert" className="w-full text-xs text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

/** Privacy and telemetry for this device, plus any remote computers connected to it. */
export function RelayTelemetrySettings() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const localLock = useAtomValue(primaryTelemetryLockAtom);
  const note = useHostNote();
  const remoteHosts =
    primaryEnvironmentId === null
      ? hosts
      : hosts.filter((host) => host.environmentId !== primaryEnvironmentId);

  return (
    <SettingsRow
      title={gt`Telemetry`}
      description={
        <>
          <T>
            Telemetry is off on this device. Relay sends no product usage data, error reports, or
            diagnostics from this app. Nothing leaves this device unless you export a file or open
            a report yourself.
          </T>{" "}
          <a
            className="underline underline-offset-2 hover:text-foreground"
            href={PRIVACY_POLICY_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            <T>Privacy</T>
          </a>
        </>
      }
      control={
        <span className="text-xs font-medium text-muted-foreground">
          <T>Off</T>
        </span>
      }
    >
      {localLock !== null && note(localLock) !== null ? (
        <p className="pb-2 text-xs text-muted-foreground">
          {gt`This computer is locked off: ${{ reason: note(localLock) }}.`}
        </p>
      ) : null}
      {remoteHosts.length === 0 ? null : (
        <div className="flex flex-col gap-1.5 pb-2">
          <p className="text-xs text-muted-foreground">
            <T>
              Other computers keep their own telemetry levels. Relay leaves them unchanged unless
              you choose a level here.
            </T>
          </p>
          <ul className="flex w-full flex-col">
            {remoteHosts.map((host) => (
              <RemoteHostRow key={host.environmentId} host={host} />
            ))}
          </ul>
        </div>
      )}
    </SettingsRow>
  );
}
