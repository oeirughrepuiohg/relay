import type { EnvironmentPresentation } from "~/state/environments";
import * as Option from "effect/Option";
import type { Machine } from "./RelayMachines";

export type Associations = Record<string, string>;
export const monitorOnly = "monitor-only";

// A display association never supplies a route, credential or permission.
export function associateMachines(
  fleet: readonly Machine[],
  environments: readonly EnvironmentPresentation[],
  pinned: Associations,
) {
  const claims = new Map<string, number>();
  const candidates = fleet.map((device) => {
    const choice = pinned[device.id];
    const names = [
      device.name,
      device.hostname,
      device.dns,
      device.dns?.split(".")[0],
      device.ssh?.host,
    ]
      .filter(Boolean)
      .map((n) => n!.toLowerCase());
    const matches = environments.filter((e) => {
      if (choice) return e.environmentId === choice;
      const hostname = e.serverConfig?.hostname?.toLowerCase();
      if (hostname && (names.includes(hostname) || names.includes(hostname.split(".")[0]!)))
        return true;
      return [e.entry, ...(e.entry.alternateRoutes ?? [])].some((route) => {
        const profile = Option.getOrNull(route.profile);
        if (!profile) return false;
        const host =
          profile._tag === "SshConnectionProfile"
            ? profile.target.hostname
            : URL.parse(profile.httpBaseUrl)?.hostname;
        return host !== undefined && names.includes(host.toLowerCase());
      });
    });
    if (!choice)
      for (const e of matches) claims.set(e.environmentId, (claims.get(e.environmentId) ?? 0) + 1);
    return { device, choice, matches };
  });
  const reserved = new Set(Object.values(pinned));
  const remember: Associations = {};
  const rows = candidates.map(({ device, choice, matches }) => {
    const match = matches.length === 1 ? matches[0] : undefined;
    const saved =
      match &&
      (choice || (!reserved.has(match.environmentId) && claims.get(match.environmentId) === 1))
        ? match
        : undefined;
    if (device.id && saved && !choice) remember[device.id] = saved.environmentId;
    return {
      device,
      saved,
      choice,
      ambiguous: !saved && (matches.length > 0 || (!!choice && choice !== monitorOnly)),
    };
  });
  return { rows, remember };
}
