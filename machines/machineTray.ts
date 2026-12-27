import { machineSnapshot, type Machine } from "../ipc/methods/machineFeed.ts";

export type MachineSnapshot = ReadonlyArray<Machine> | "offline" | null;

export interface MachineAlert {
  readonly name: string;
  readonly message: string;
  readonly level: string;
}

export interface MachineHealth {
  readonly summary: string;
  readonly alerts: ReadonlyArray<MachineAlert>;
}

/** Reads the shared Machines feed for the status menu. */
export const readMachineSnapshot = (): Promise<MachineSnapshot> => machineSnapshot();

/**
 * Formats a Machine snapshot for the single desktop tray menu. When neither a hub nor local
 * Tailscale is available (`null`), the Machines section stays hidden; an unreachable configured
 * hub without Tailscale fallback shows that Machines are unavailable.
 */
export function summarizeMachineHealth(snapshot: MachineSnapshot): MachineHealth | null {
  if (snapshot === null) return null;
  const machines = snapshot === "offline" ? [] : snapshot;
  const alerts = machines
    .flatMap((machine) => machine.alerts.map((alert) => ({ name: machine.name, ...alert })))
    .sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"));
  const onlineCount = machines.filter((machine) => machine.online).length;
  const alertSuffix =
    alerts.length > 0 ? ` · ${alerts.length} ${alerts.length === 1 ? "alert" : "alerts"}` : "";
  const summary =
    snapshot === "offline"
      ? "Machines unavailable"
      : `${onlineCount}/${machines.length} online${alertSuffix}`;
  return { summary, alerts };
}
