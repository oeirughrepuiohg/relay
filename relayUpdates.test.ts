// What a Relay build does differently in the updater it shares with upstream: it only has Nightly.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness, type UpdatesHarnessOptions } from "./updatesTestHarness.ts";

const inRelay = <E>(
  options: UpdatesHarnessOptions,
  test: (
    harness: ReturnType<typeof makeHarness>,
    updates: DesktopUpdates.DesktopUpdates["Service"],
  ) => Effect.Effect<void, E, DesktopAppSettings.DesktopAppSettings>,
) => {
  const harness = makeHarness({
    relay: true,
    appVersion: "0.1.19-nightly.20261228.1",
    ...options,
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* test(harness, updates);
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
};

describe("DesktopUpdates in a Relay build", () => {
  // The settings file is shared with an installed upstream app, which can have Stable saved there.
  it.effect("offers the next Nightly when Stable is the saved track", () =>
    inRelay({ savedChannel: "latest" }, (harness, updates) =>
      Effect.gen(function* () {
        yield* updates.check("startup");
        harness.emit("update-available", { version: "0.1.19-nightly.20261229.1" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.channel, "nightly");
        assert.equal(state.availableVersion, "0.1.19-nightly.20261229.1");
        assert.isNull(state.errorContext);
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.equal((yield* settings.get).updateChannel, "latest");
      }),
    ),
  );

  // Upstream would offer this one: a Stable build with Stable saved.
  it.effect("never offers or installs a Stable release", () =>
    inRelay({ appVersion: "0.1.18", savedChannel: "latest" }, (harness, updates) =>
      Effect.gen(function* () {
        yield* updates.check("startup");
        harness.emit("update-available", { version: "0.1.20" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);

        harness.emit("update-downloaded", { version: "0.1.20" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);
        yield* updates.install;
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    ),
  );

  it.effect("refuses to switch to Stable, says why, and keeps updating", () =>
    inRelay({ savedChannel: "nightly" }, (harness, updates) =>
      Effect.gen(function* () {
        const error = yield* updates.setChannel("latest").pipe(Effect.flip);
        assert.include(error.message, "Relay desktop only supports nightly updates.");

        const state = yield* updates.getState;
        assert.equal(state.channel, "nightly");
        assert.isTrue(state.enabled);
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.equal((yield* settings.get).updateChannel, "nightly");
        assert.isTrue((yield* updates.check("menu")).checked);
        assert.equal(harness.checkCount(), 1);
      }),
    ),
  );

  it.effect("leaves the saved track alone when Nightly is picked", () =>
    inRelay({ savedChannel: "latest" }, (_harness, updates) =>
      Effect.gen(function* () {
        assert.equal((yield* updates.setChannel("nightly")).channel, "nightly");
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.equal((yield* settings.get).updateChannel, "latest");
      }),
    ),
  );

  it.effect("does not suggest Stable when a policy blocks Nightly", () => {
    const message = "Example Corp manages Relay updates.";
    return inRelay(
      {
        policy: {
          ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
          message,
          allowNightly: false,
          feedUrl: "https://updates.example.com/relay",
        },
      },
      (harness, updates) =>
        Effect.gen(function* () {
          const state = yield* updates.getState;
          assert.equal(state.status, "disabled");
          assert.equal(state.message, message);
          assert.isFalse((yield* updates.check("menu")).checked);
          assert.equal(harness.checkCount(), 0);
        }),
    );
  });
});
