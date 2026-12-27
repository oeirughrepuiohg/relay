import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { setAppearanceMode, setTheme } from "~/hooks/useTheme";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  invalidateCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "~/themePalette";
import { render } from "../../../test/render";
import { RELAY_THEME_SYNC_STORAGE_KEY, startRelayThemeSync, type ThemeSyncRecord } from "./themeSync";
import { ThemeSyncRow } from "./ThemeSyncRow";

function clearThemeStorage() {
  localStorage.removeItem(RELAY_THEME_SYNC_STORAGE_KEY);
  localStorage.removeItem("t3code:theme");
  localStorage.removeItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
  localStorage.removeItem(THEME_FOLLOW_SYSTEM_STORAGE_KEY);
  localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
  localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
  invalidateCustomThemes();
}

function makeFakeHub(initial?: Partial<ThemeSyncRecord>) {
  let state: ThemeSyncRecord = {
    version: 1,
    enabled: false,
    devices: {},
    self_device: "mac-studio",
    known_devices: ["laptop", "mac-studio"],
    revision: 0,
    updated_at: null,
    updated_by: null,
    state: null,
    ...initial,
  };
  const pushes: unknown[] = [];

  const bridge = {
    snapshot: async () => "[]",
    themePull: vi.fn(async () => JSON.stringify({ status: "ok", record: state })),
    themePush: vi.fn(async (raw: string) => {
      const body = JSON.parse(raw) as {
        config?: { enabled?: boolean; devices?: Record<string, boolean> };
        state?: ThemeSyncRecord["state"];
        expectedRevision?: number;
      };
      pushes.push(body);
      if (body.config) {
        state = {
          ...state,
          enabled: body.config.enabled ?? state.enabled,
          devices: { ...state.devices, ...(body.config.devices ?? {}) },
        };
      }
      if (body.state !== undefined) {
        if (!state.enabled || state.devices[state.self_device] === false) {
          return JSON.stringify({ status: "conflict", record: state });
        }
        if (body.expectedRevision !== undefined && body.expectedRevision !== state.revision) {
          return JSON.stringify({ status: "conflict", record: state });
        }
        state = {
          ...state,
          revision: state.revision + 1,
          updated_at: new Date().toISOString(),
          updated_by: state.self_device,
          state: body.state,
        };
      }
      return JSON.stringify({ status: "ok", record: state });
    }),
  };

  return {
    bridge,
    pushes,
    getRecord: () => state,
    setRecord: (next: Partial<ThemeSyncRecord>) => {
      state = { ...state, ...next };
    },
  };
}

let stopSync: (() => void) | null = null;

beforeEach(() => {
  clearThemeStorage();
});

afterEach(() => {
  stopSync?.();
  stopSync = null;
  clearThemeStorage();
  delete window.relayMachines;
});

it("supports global and per-device toggles, syncing themes and preserving local custom themes on join", async () => {
  const customLocal = {
    id: "local-amber",
    label: "Local Amber",
    appearance: "dark",
    colors: {
      canvas: "#1a1410",
      accent: "#e09030",
    },
  };
  const customRemote = {
    id: "remote-nord",
    label: "Remote Nord",
    appearance: "dark",
    colors: {
      canvas: "#1e222a",
      accent: "#88c0d0",
    },
  };
  localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify([customLocal]));
  invalidateCustomThemes();
  setTheme("ember");
  setAppearanceMode("light");

  const hub = makeFakeHub({
    enabled: false,
    devices: { laptop: true, "mac-studio": true },
    revision: 2,
    updated_by: "laptop",
    updated_at: "2026-12-26T18:00:00Z",
    state: {
      theme: "remote-nord",
      appearanceMode: "dark",
      themeHalves: null,
      customThemes: [customRemote],
    },
  });
  window.relayMachines = hub.bridge;
  stopSync = startRelayThemeSync();

  await using screen = await render(<ThemeSyncRow />);

  // Global sync starts off, so local theme is untouched.
  const globalSwitch = screen.getByRole("switch", { name: "Sync theme across machines" });
  const thisDeviceSwitch = screen.getByRole("switch", {
    name: "Sync theme on this device (mac-studio)",
  });
  const laptopSwitch = screen.getByRole("switch", { name: "Sync theme on laptop" });
  await expect.element(globalSwitch).not.toBeChecked();
  await expect.element(thisDeviceSwitch).toBeChecked();
  await expect.element(laptopSwitch).toBeChecked();
  expect(localStorage.getItem("t3code:theme")).toBe("ember");

  // Toggle another device (laptop) off right from this desktop.
  await laptopSwitch.click();
  await vi.waitFor(() => expect(hub.getRecord().devices.laptop).toBe(false));
  await expect.element(laptopSwitch).not.toBeChecked();

  // Enable global sync: adopts hub's theme while merging local-only custom themes back to hub.
  await globalSwitch.click();
  await vi.waitFor(() => expect(localStorage.getItem("t3code:theme")).toBe("remote-nord"));
  expect(localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY)).toBe("dark");
  await vi.waitFor(() => expect(hub.getRecord().revision).toBe(3));
  const mergedIds = hub.getRecord().state?.customThemes.map((t) => t.id);
  expect(mergedIds).toEqual(["remote-nord", "local-amber"]);

  // Local theme change pushes automatically when both global and this device are enabled.
  setTheme("ocean");
  await vi.waitFor(() => expect(hub.getRecord().state?.theme).toBe("ocean"));
  expect(hub.getRecord().revision).toBe(4);

  // Turning off this device pauses local pushes/pulls while keeping global sync on.
  await thisDeviceSwitch.click();
  await vi.waitFor(() => expect(hub.getRecord().devices["mac-studio"]).toBe(false));
  await expect.element(globalSwitch).toBeChecked();
  await expect.element(thisDeviceSwitch).not.toBeChecked();

  const pushesBeforeLocalEdit = hub.pushes.length;
  setTheme("grove");
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(hub.pushes.length).toBe(pushesBeforeLocalEdit);
  expect(hub.getRecord().state?.theme).toBe("ocean");

  // Remote updates do not overwrite this device while this device is disabled.
  hub.setRecord({
    revision: 5,
    updated_by: "laptop",
    state: {
      theme: "iris",
      appearanceMode: "light",
      themeHalves: null,
      customThemes: [customRemote],
    },
  });
  window.dispatchEvent(new Event("focus"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(localStorage.getItem("t3code:theme")).toBe("grove");

  // Re-enabling this device adopts the latest hub theme again.
  await thisDeviceSwitch.click();
  await vi.waitFor(() => expect(localStorage.getItem("t3code:theme")).toBe("iris"));
  expect(localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY)).toBe("light");

  // Turning off global sync stops syncing altogether.
  await globalSwitch.click();
  await vi.waitFor(() => expect(hub.getRecord().enabled).toBe(false));
  const pushesAfterGlobalOff = hub.pushes.length;
  setTheme("ember");
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(hub.pushes.length).toBe(pushesAfterGlobalOff);
});

it("shows guidance and disables global toggle when Relay Machines is unconfigured", async () => {
  window.relayMachines = {
    snapshot: async () => "null",
    themePull: vi.fn(async () => JSON.stringify({ status: "unconfigured" })),
    themePush: vi.fn(async () => JSON.stringify({ status: "unconfigured" })),
  };
  stopSync = startRelayThemeSync();

  await using screen = await render(<ThemeSyncRow />);
  const globalSwitch = screen.getByRole("switch", { name: "Sync theme across machines" });
  await expect.element(globalSwitch).toBeDisabled();
  await expect
    .element(screen.getByText(/Configure Relay Machines/))
    .toBeVisible();
  expect(screen.getByRole("switch", { name: /Sync theme on this device/ }).query()).toBeNull();
});

it("offers an inline Set up hub button when hub setup IPC is available and unconfigured", async () => {
  window.relayMachines = {
    snapshot: async () => "null",
    themePull: vi.fn(async () => JSON.stringify({ status: "unconfigured" })),
    themePush: vi.fn(async () => JSON.stringify({ status: "unconfigured" })),
    hubStatus: vi.fn(async () =>
      JSON.stringify({
        configured: false,
        configUrl: null,
        baseUrl: null,
        dashboardUrl: null,
        mcpUrl: null,
        host: null,
        reachable: false,
        error: null,
        hubDevice: null,
        selfDevice: null,
        machinesCount: null,
        alertsCount: null,
        themeSync: null,
        isHostedHere: false,
        localHub: {
          platform: "darwin",
          installed: false,
          running: false,
          healthy: false,
          host: "100.64.0.10",
          port: 8765,
          url: "http://studio.tail.example:8765",
          machinesUrl: "http://studio.tail.example:8765/machines",
          mcpUrl: "http://studio.tail.example:8765/mcp",
          dataDir: "/tmp/relay-machines",
          logPath: "/tmp/relay-machines/logs/hub.log",
          reporterInstalled: false,
          tailscaleAvailable: true,
          tailscaleIp: "100.64.0.10",
          tailscaleName: "studio",
          tailscaleDns: "studio.tail.example",
          uvAvailable: true,
          pythonAvailable: true,
          pythonVersion: "3.13.0",
          canInstall: true,
          bundledSource: true,
        },
      }),
    ),
    hubScan: vi.fn(async () => "[]"),
  };
  stopSync = startRelayThemeSync();

  await using screen = await render(<ThemeSyncRow />);
  const setupButton = screen.getByRole("button", { name: "Set up hub" });
  await expect.element(setupButton).toBeVisible();
  await setupButton.click();
  await expect.element(page.getByRole("button", { name: "Host hub on this device" })).toBeVisible();
});

it("offers an inline Update hub button when the hub does not support theme syncing yet", async () => {
  const hub = makeFakeHub({ enabled: false });
  let updated = false;
  const hubUpdate = vi.fn(async () => {
    updated = true;
    return JSON.stringify({ ok: true, message: "Updated Machines hub to 0.3.0." });
  });
  window.relayMachines = {
    snapshot: async () => "[]",
    themePull: vi.fn(async () =>
      updated ? hub.bridge.themePull() : JSON.stringify({ status: "unsupported" }),
    ),
    themePush: hub.bridge.themePush,
    hubUpdate,
  };
  stopSync = startRelayThemeSync();

  await using screen = await render(<ThemeSyncRow />);
  const updateButton = screen.getByRole("button", { name: "Update hub" });
  await expect.element(updateButton).toBeVisible();
  await updateButton.click();
  expect(hubUpdate).toHaveBeenCalledWith("{}");
  await expect
    .element(screen.getByRole("switch", { name: "Sync theme across machines" }))
    .not.toBeDisabled();
});
