import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DesktopIpc from "../DesktopIpc.ts";
import { machineSnapshot } from "./machineFeed.ts";

export const relayMachines = DesktopIpc.makeIpcMethod({
  channel: "relay:machines",
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.machines")(function* () {
    return JSON.stringify(yield* Effect.promise(machineSnapshot));
  }),
});
