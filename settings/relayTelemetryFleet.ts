import type { TelemetryFleet } from "./telemetryFleet.logic";

/** Relay sends nothing from this device, so there is no level to keep in step. */
export const createRelayTelemetryFleet = ({
  hostsAtom,
}: Pick<TelemetryFleet, "hostsAtom">): TelemetryFleet => ({
  hostsAtom,
  apply: async (tier) => ({
    plan: { tier, writes: [], unchanged: [] },
    localSaved: false,
    failed: [],
  }),
  localTier: () => "off",
  subscribeLocalTier: () => () => {},
  hasUnsavedReduction: () => false,
  changeStep: () => "none",
  start: () => () => {},
});
