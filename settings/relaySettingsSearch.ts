import { type Msg, msg } from "gt-react";

import type { SettingsPath, SettingsSearchItem, UpstreamSettingsId } from "./settingsSearch";

/** Relay's one Machines page holds what upstream splits into Environments and Sharing & access. */
export const RELAY_SECTION_LABELS: Partial<Record<SettingsPath, string | Msg>> = {
  "/settings/devices": msg("Mobile devices"),
  "/settings/connections": msg("Machines"),
  "/settings/access": msg("Machines"),
};

/** Rows that Relay adds, each before the upstream row it is listed above. */
const ADDED_ROWS = {
  "setting-appearance-contrast": [
    {
      id: "theme-sync",
      title: msg("Sync theme across machines"),
      to: "/settings/appearance",
      searchTerms: [msg("theme sync machines appearance color scheme custom themes relay global")],
      desktopOnly: true,
    },
    {
      id: "theme-sync-device",
      title: msg("Sync on this device"),
      to: "/settings/appearance",
      searchTerms: [msg("theme sync per device machine local exclude pause")],
      desktopOnly: true,
    },
  ],
  "cli-command": [
    {
      id: "privacy-diagnostics",
      title: msg("Privacy & diagnostics"),
      to: "/settings/about",
      searchTerms: [
        msg("Privacy policy"),
        msg(
          "privacy telemetry analytics usage data tracking opt out diagnostics logs traces processes failures resource monitor",
        ),
      ],
    },
  ],
  "mcp-servers": [
    {
      id: "computer-use",
      title: msg("Computer use"),
      to: "/settings/tools",
      scope: "environment",
      localEnvironmentOnly: true,
      desktopOnly: true,
      macOnly: true,
      searchTerms: [msg("mac apps control screen click type peekaboo full access ask first")],
    },
  ],
  "connect-device-approval": [
    {
      id: "cloud-agents",
      localEnvironmentOnly: true,
      desktopOnly: true,
      title: msg("Cloud apps"),
      to: "/settings/connections",
      targetId: "connections-environment",
      searchTerms: [msg("claude duet chatgpt cloud agents mcp public address tailscale funnel")],
    },
  ],
  "load-balancing": [
    {
      id: "relay-hub",
      title: msg("Machines hub"),
      to: "/settings/connections",
      searchTerms: [msg("hub tailscale alerts theme sync mcp monitor reporter background service")],
      desktopOnly: true,
    },
  ],
} as const satisfies Partial<Record<UpstreamSettingsId, ReadonlyArray<SettingsSearchItem>>>;

export type RelaySettingsId = (typeof ADDED_ROWS)[keyof typeof ADDED_ROWS][number]["id"];

/** Upstream rows that Relay words or places differently. `null` leaves a row out. */
const CHANGED_ROWS: Partial<Record<UpstreamSettingsId, Partial<SettingsSearchItem> | null>> = {
  "update-track": null,
  "mobile-app": null,
  "host-request-notifications": null,
  telemetry: { hiddenFromSearch: true },
  "agent-feedback": { hiddenFromSearch: true },
  "guest-links": { cloudOnly: true },
  "shared-threads": { cloudOnly: true },
  "keep-running-in-tray": {
    to: "/settings/connections",
    searchTerms: [msg("system tray background desktop close window minimize hide server agents")],
  },
  "cli-command": {
    title: msg("Upstream CLI"),
    searchTerms: [msg("upstream t3 cli terminal shell path install command line")],
  },
  diagnostics: { to: "/settings/about" },
  "all-clients": { title: msg("Paired devices & links") },
  "linked-environments": { title: msg("Agent access") },
  "remote-environments": {
    title: msg("Machines"),
    searchTerms: [
      msg(
        "machines environments health add pair backend host code ssh config agent tunnel saved t3 connect",
      ),
    ],
  },
};

/** Upstream's rows as Relay shows them. Everything on Sharing & access is on Machines instead. */
export function relaySettingsRows(
  rows: ReadonlyArray<SettingsSearchItem>,
): ReadonlyArray<SettingsSearchItem> {
  const added: Readonly<Record<string, ReadonlyArray<SettingsSearchItem>>> = ADDED_ROWS;
  const changed: Readonly<Record<string, Partial<SettingsSearchItem> | null | undefined>> =
    CHANGED_ROWS;
  return rows.flatMap((row) => {
    const before = added[row.id] ?? [];
    const change = changed[row.id];
    if (change === null) return before;
    const to = row.to === "/settings/access" ? "/settings/connections" : row.to;
    return [...before, { ...row, to, ...change }];
  });
}
