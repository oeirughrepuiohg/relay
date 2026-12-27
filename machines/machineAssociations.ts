import type { EnvironmentPresentation } from "~/state/environments";
import * as Option from "effect/Option";
import type { Machine } from "./RelayMachines";

export type Associations = Record<string, string>;
export const monitorOnly = "monitor-only";

function isIpLiteral(value: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) || value.includes(":");
}

function normalizeHost(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  return cleaned || null;
}

function addHostTokens(target: Set<string>, raw: string | null | undefined) {
  const cleaned = normalizeHost(raw);
  if (!cleaned) return;
  target.add(cleaned);
  if (!isIpLiteral(cleaned) && cleaned.includes(".")) {
    const short = cleaned.split(".")[0];
    if (short) target.add(short);
  }
}

// A display association never supplies a route, credential or permission.
export function associateMachines(
  fleet: readonly Machine[],
  environments: readonly EnvironmentPresentation[],
  pinned: Associations,
) {
  const claims = new Map<string, number>();
  const candidates = fleet.map((device) => {
    const choice = pinned[device.id];
    const names = new Set<string>();
    addHostTokens(names, device.name);
    addHostTokens(names, device.hostname);
    addHostTokens(names, device.dns);
    addHostTokens(names, device.ssh?.host);
    for (const ip of device.ips ?? []) {
      addHostTokens(names, ip);
    }
    const matches = environments.filter((e) => {
      if (choice) return e.environmentId === choice;
      const hostname = normalizeHost(e.serverConfig?.hostname);
      if (
        hostname &&
        (names.has(hostname) || (!isIpLiteral(hostname) && names.has(hostname.split(".")[0]!)))
      )
        return true;
      return [e.entry, ...(e.entry.alternateRoutes ?? [])].some((route) => {
        const profile = Option.getOrNull(route.profile);
        if (!profile) return false;
        const host = normalizeHost(
          profile._tag === "SshConnectionProfile"
            ? profile.target.hostname
            : URL.parse(profile.httpBaseUrl)?.hostname,
        );
        return host !== null && names.has(host);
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
