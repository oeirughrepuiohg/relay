import { useCallback, useEffect, useState } from "react";
import { notifyMachineFeedChanged } from "./RelayMachines";
import { refreshRelayThemeSync } from "../settings/themeSync";

export type RelayHubStatusSummary = {
  readonly configured: boolean;
  readonly baseUrl: string | null;
  readonly host: string | null;
  readonly reachable: boolean;
  readonly hubDevice: string | null;
  readonly themeSync: boolean | null;
  readonly serviceVersion?: string | null;
  readonly bundledVersion?: string | null;
  readonly updateAvailable?: boolean;
  readonly canSelfUpdate?: boolean;
  readonly isHostedHere: boolean;
};

export type RelayHubUpdatePlan =
  | {
      readonly kind: "update";
      readonly label: string;
      readonly targetRef: string | null;
      readonly isHostedHere: boolean;
    }
  | {
      readonly kind: "skipped";
      readonly label: string;
      readonly reason: string;
    };

export type RelayHubUpdateOutcome =
  | { readonly status: "updated"; readonly label: string }
  | { readonly status: "failed"; readonly label: string; readonly message: string };

const HUB_POLL_INTERVAL_MS = 5 * 60_000;

let cachedHubStatus: RelayHubStatusSummary | null = null;
let inFlightHubCheck: Promise<RelayHubStatusSummary | null> | null = null;
const hubListeners = new Set<() => void>();

function emitHubStatusChanged(): void {
  for (const listener of hubListeners) {
    listener();
  }
}

export function notifyRelayHubStatusChanged(): void {
  void refreshRelayHubStatus();
}

export async function refreshRelayHubStatus(): Promise<RelayHubStatusSummary | null> {
  if (typeof window === "undefined" || typeof window.relayMachines?.hubStatus !== "function") {
    return null;
  }
  if (inFlightHubCheck) return inFlightHubCheck;
  const req = window.relayMachines
    .hubStatus()
    .then((raw) => {
      const parsed = JSON.parse(raw) as RelayHubStatusSummary;
      cachedHubStatus = parsed;
      emitHubStatusChanged();
      return parsed;
    })
    .catch(() => cachedHubStatus)
    .finally(() => {
      if (inFlightHubCheck === req) inFlightHubCheck = null;
    });
  inFlightHubCheck = req;
  return req;
}

export function resolveRelayHubUpdatePlan(
  status: RelayHubStatusSummary | null,
  localUpdateVersion: string | null,
): RelayHubUpdatePlan | null {
  if (!status || !status.configured || !status.reachable) return null;
  const label = status.hubDevice || status.host || "Machines hub";
  const needsCatchUp = status.updateAvailable === true || status.themeSync !== true;
  const followAppUpdate = localUpdateVersion !== null && status.canSelfUpdate === true;
  if (!needsCatchUp && !followAppUpdate) return null;
  if (status.canSelfUpdate === true) {
    return {
      kind: "update",
      label,
      targetRef: localUpdateVersion ? `v${localUpdateVersion}` : null,
      isHostedHere: status.isHostedHere,
    };
  }
  return {
    kind: "skipped",
    label,
    reason: "needs a manual update",
  };
}

export async function runRelayHubUpdate(
  plan: Extract<RelayHubUpdatePlan, { kind: "update" }>,
): Promise<RelayHubUpdateOutcome> {
  const api = typeof window !== "undefined" ? window.relayMachines : undefined;
  if (!api?.hubUpdate) {
    return {
      status: "failed",
      label: plan.label,
      message: "Hub updates are not available in this build.",
    };
  }
  try {
    const payload = JSON.stringify(plan.targetRef ? { targetRef: plan.targetRef } : {});
    const parsed = JSON.parse(await api.hubUpdate(payload)) as {
      ok?: boolean;
      error?: string;
      status?: RelayHubStatusSummary;
    };
    if (parsed.status) {
      cachedHubStatus = parsed.status;
      emitHubStatusChanged();
    } else {
      void refreshRelayHubStatus();
    }
    notifyMachineFeedChanged();
    refreshRelayThemeSync();
    if (!parsed.ok) {
      return {
        status: "failed",
        label: plan.label,
        message: parsed.error || "Hub update failed.",
      };
    }
    return { status: "updated", label: plan.label };
  } catch (error) {
    return {
      status: "failed",
      label: plan.label,
      message: error instanceof Error ? error.message : "Hub update failed.",
    };
  }
}

export function useRelayHubUpdate(
  localUpdateVersion: string | null,
  refreshNow = false,
): {
  readonly plan: RelayHubUpdatePlan | null;
  readonly refresh: () => Promise<RelayHubStatusSummary | null>;
} {
  const [status, setStatus] = useState<RelayHubStatusSummary | null>(() => cachedHubStatus);
  const available =
    typeof window !== "undefined" && typeof window.relayMachines?.hubStatus === "function";

  const refresh = useCallback(() => refreshRelayHubStatus(), []);

  useEffect(() => {
    if (!available) return;
    const onChange = () => setStatus(cachedHubStatus);
    hubListeners.add(onChange);
    void refreshRelayHubStatus();
    const timer = window.setInterval(() => {
      void refreshRelayHubStatus();
    }, HUB_POLL_INTERVAL_MS);
    return () => {
      hubListeners.delete(onChange);
      window.clearInterval(timer);
    };
  }, [available]);

  useEffect(() => {
    if (!available || !refreshNow) return;
    void refreshRelayHubStatus();
  }, [available, refreshNow]);

  return {
    plan: available ? resolveRelayHubUpdatePlan(status, localUpdateVersion) : null,
    refresh,
  };
}
