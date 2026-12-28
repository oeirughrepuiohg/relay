import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DesktopIpc from "../DesktopIpc.ts";
import { cloudAgentsAction } from "./cloudAgents.ts";
import { computerUseAction } from "./computerUse.ts";
import {
  connectHub,
  controlLocalHub,
  disconnectHub,
  getHubStatus,
  installLocalReporter,
  scanHubs,
  setupLocalHub,
  uninstallLocalReporter,
  updateHub,
} from "./hubManager.ts";
import { machineSnapshot, themeSyncPull, themeSyncPush } from "./machineFeed.ts";

export const relayMachines = DesktopIpc.makeIpcMethod({
  channel: "relay:machines",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.machines")(function* () {
    return JSON.stringify(yield* Effect.promise(machineSnapshot));
  }),
});

export const relayThemePull = DesktopIpc.makeIpcMethod({
  channel: "relay:theme-pull",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.themePull")(function* () {
    return JSON.stringify(yield* Effect.promise(themeSyncPull));
  }),
});

export const relayThemePush = DesktopIpc.makeIpcMethod({
  channel: "relay:theme-push",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.themePush")(function* (payload) {
    return JSON.stringify(yield* Effect.promise(() => themeSyncPush(payload)));
  }),
});

export const relayHubStatus = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-status",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubStatus")(function* () {
    return JSON.stringify(yield* Effect.promise(getHubStatus));
  }),
});

export const relayHubScan = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-scan",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubScan")(function* () {
    return JSON.stringify(yield* Effect.promise(scanHubs));
  }),
});

export const relayHubConnect = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-connect",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubConnect")(function* (rawUrl) {
    return JSON.stringify(yield* Effect.promise(() => connectHub(rawUrl)));
  }),
});

export const relayHubDisconnect = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-disconnect",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubDisconnect")(function* () {
    return JSON.stringify(yield* Effect.promise(disconnectHub));
  }),
});

export const relayHubSetupLocal = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-setup-local",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubSetupLocal")(function* (rawOptions) {
    let options: { port?: number; ntfyUrl?: string } = {};
    try {
      const parsed: unknown = rawOptions ? JSON.parse(rawOptions) : {};
      if (typeof parsed === "object" && parsed !== null) {
        options = parsed as { port?: number; ntfyUrl?: string };
      }
    } catch {
      options = {};
    }
    return JSON.stringify(yield* Effect.promise(() => setupLocalHub(options)));
  }),
});

export const relayHubControlLocal = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-control-local",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubControlLocal")(function* (action) {
    if (action !== "start" && action !== "stop" && action !== "uninstall") {
      return JSON.stringify({ ok: false, error: `Unknown hub action: ${action}` });
    }
    return JSON.stringify(yield* Effect.promise(() => controlLocalHub(action)));
  }),
});

export const relayHubInstallReporter = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-install-reporter",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubInstallReporter")(function* (rawHubUrl) {
    return JSON.stringify(yield* Effect.promise(() => installLocalReporter(rawHubUrl || undefined)));
  }),
});

export const relayHubUninstallReporter = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-uninstall-reporter",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubUninstallReporter")(function* () {
    return JSON.stringify(yield* Effect.promise(uninstallLocalReporter));
  }),
});

export const relayHubUpdate = DesktopIpc.makeIpcMethod({
  channel: "relay:hub-update",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.hubUpdate")(function* (rawOptions) {
    let options: { targetRef?: string | null } = {};
    try {
      const parsed: unknown = rawOptions ? JSON.parse(rawOptions) : {};
      if (typeof parsed === "object" && parsed !== null) {
        options = parsed as { targetRef?: string | null };
      }
    } catch {
      options = {};
    }
    return JSON.stringify(yield* Effect.promise(() => updateHub(options)));
  }),
});

export const relayCloudAgents = DesktopIpc.makeIpcMethod({
  channel: "relay:cloud-agents",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.cloudAgents")(function* (action) {
    return JSON.stringify(yield* Effect.promise(() => cloudAgentsAction(action)));
  }),
});

export const relayComputerUse = DesktopIpc.makeIpcMethod({
  channel: "relay:computer-use",
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.computerUse")(function* (action) {
    return JSON.stringify(yield* Effect.promise(() => computerUseAction(action)));
  }),
});
