import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { notifyRelayHubStatusChanged } from "../sidebar/hubUpdate";
import { notifyMachineFeedChanged } from "../sidebar/RelayMachines";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { HubSetupDialog } from "./HubSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useRelayThemeSync } from "./themeSync";

export function ThemeSyncRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [hubDialogOpen, setHubDialogOpen] = useState(false);
  const [updatingHub, setUpdatingHub] = useState(false);
  const {
    available,
    globalEnabled,
    thisDeviceEnabled,
    selfDevice,
    knownDevices,
    devices,
    phase,
    updatedBy,
    setGlobalEnabled,
    setDeviceEnabled,
    refresh,
  } = useRelayThemeSync();

  useEffect(() => {
    if (available) refresh();
  }, [available, refresh]);

  if (!available) return null;

  const isUnavailable = phase === "unconfigured" || phase === "unsupported";
  const canOpenHubSetup =
    typeof window !== "undefined" && typeof window.relayMachines?.hubStatus === "function";
  const canUpdateHub =
    typeof window !== "undefined" && typeof window.relayMachines?.hubUpdate === "function";
  const otherDevices = knownDevices.filter((name) => name !== selfDevice);

  async function handleUpdateHub() {
    const api = window.relayMachines;
    if (!api?.hubUpdate || updatingHub) return;
    setUpdatingHub(true);
    try {
      const result = JSON.parse(await api.hubUpdate("{}")) as {
        ok?: boolean;
        error?: string;
        message?: string;
      };
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not update Machines hub`,
          description: result.error,
        });
        return;
      }
      notifyMachineFeedChanged();
      notifyRelayHubStatusChanged();
      refresh();
      toastManager.add({
        type: "success",
        title: gt`Machines hub updated`,
        description: result.message,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not update Machines hub`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setUpdatingHub(false);
    }
  }

  let globalDescription: string;
  if (phase === "unconfigured") {
    globalDescription = canOpenHubSetup
      ? gt`Connect or start a Relay Machines hub to sync themes across desktops.`
      : gt`Configure Relay Machines (~/.config/relay/machines.json) to sync themes across desktops.`;
  } else if (phase === "unsupported") {
    globalDescription = gt`Update the Relay Machines service to enable theme syncing.`;
  } else if (phase === "offline") {
    globalDescription = gt`Relay Machines unavailable — changes will sync when reconnected.`;
  } else if (!globalEnabled) {
    globalDescription = gt`Sync your selected theme, color scheme, and custom themes across desktops via Relay Machines.`;
  } else if (!thisDeviceEnabled) {
    globalDescription = gt`Enabled across machines, paused on this device.`;
  } else if (phase === "syncing") {
    globalDescription = gt`Syncing theme with Relay Machines…`;
  } else if (updatedBy) {
    globalDescription = gt`Synced via Relay Machines · last updated by ${{ machine: updatedBy }}.`;
  } else {
    globalDescription = gt`Synced via Relay Machines.`;
  }

  const thisDeviceDescription = !globalEnabled
    ? selfDevice
      ? gt`${{ device: selfDevice }} · Turn on global theme sync above to sync this device.`
      : gt`Turn on global theme sync above to sync this device.`
    : thisDeviceEnabled
      ? selfDevice
        ? gt`${{ device: selfDevice }} · Follows and shares theme changes with other enabled machines.`
        : gt`Follows and shares theme changes with other enabled machines.`
      : selfDevice
        ? gt`${{ device: selfDevice }} · Keeps its own local theme without pushing or pulling changes.`
        : gt`Keeps its own local theme without pushing or pulling changes.`;

  return (
    <SettingsSection id="theme-sync-section" title={gt`Theme sync`}>
      <SettingsRow
        {...searchableSetting("theme-sync")}
        description={globalDescription}
        control={
          <div className="flex items-center gap-2">
            {phase === "unconfigured" && canOpenHubSetup ? (
              <Button size="xs" variant="outline" onClick={() => setHubDialogOpen(true)}>
                {gt`Set up hub`}
              </Button>
            ) : phase === "unsupported" && canUpdateHub ? (
              <Button
                size="xs"
                variant="outline"
                disabled={updatingHub}
                onClick={() => void handleUpdateHub()}
              >
                {updatingHub ? gt`Updating hub…` : gt`Update hub`}
              </Button>
            ) : null}
            <Switch
              checked={globalEnabled}
              disabled={isUnavailable}
              onCheckedChange={(checked) => setGlobalEnabled(Boolean(checked))}
              aria-label={gt`Sync theme across machines`}
            />
          </div>
        }
      />
      {canOpenHubSetup ? (
        <HubSetupDialog open={hubDialogOpen} onOpenChange={setHubDialogOpen} />
      ) : null}
      {!isUnavailable ? (
        <SettingsRow
          {...searchableSetting("theme-sync-device")}
          description={thisDeviceDescription}
          control={
            <Switch
              checked={thisDeviceEnabled}
              onCheckedChange={(checked) => setDeviceEnabled(selfDevice, Boolean(checked))}
              aria-label={
                selfDevice
                  ? gt`Sync theme on this device (${{ device: selfDevice }})`
                  : gt`Sync theme on this device`
              }
            />
          }
        />
      ) : null}
      {!isUnavailable && otherDevices.length > 0 ? (
        <SettingsRow
          title={gt`Other machines`}
          description={
            globalEnabled
              ? gt`Choose which other machines participate in theme syncing.`
              : gt`Per-device preferences are remembered and take effect when global theme sync is on.`
          }
        >
          <div className="divide-y divide-border/70 rounded-lg border border-border/70 px-3">
            {otherDevices.map((device) => {
              const checked = devices[device] !== false;
              return (
                <div
                  key={device}
                  className="flex items-center justify-between gap-3 py-2 text-sm"
                >
                  <span className="min-w-0 truncate font-medium text-foreground">{device}</span>
                  <Switch
                    checked={checked}
                    onCheckedChange={(next) => setDeviceEnabled(device, Boolean(next))}
                    aria-label={gt`Sync theme on ${{ device }}`}
                  />
                </div>
              );
            })}
          </div>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}
