import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DesktopIpc from "../DesktopIpc.ts";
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
