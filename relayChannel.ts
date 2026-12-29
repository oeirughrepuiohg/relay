import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";

const RELAY_APP_NAME = "Relay";
const RELAY_UPDATE_FEED_OWNER = "oeirughrepuiohg";
const RELAY_UPDATE_FEED_REPO = "relay";

export const RELAY_DESKTOP_UPDATE_CHANNEL = "nightly" as const satisfies DesktopUpdateChannel;

/**
 * Relay desktop builds only ship nightly releases and must not inherit another desktop app's
 * saved Stable preference. The branded app name, the Relay GitHub feed baked into packaged builds
 * and the macOS Relay installer all identify a Relay desktop.
 */
export function isRelayDesktop(input: {
  readonly brandingBaseName?: string | undefined;
  readonly updateFeed?: Readonly<Record<string, string>> | undefined;
  readonly usesRelayInstaller?: boolean | undefined;
}): boolean {
  const feed = input.updateFeed;
  return (
    input.usesRelayInstaller === true ||
    input.brandingBaseName?.trim().toLowerCase() === RELAY_APP_NAME.toLowerCase() ||
    (feed?.owner?.trim().toLowerCase() === RELAY_UPDATE_FEED_OWNER &&
      feed?.repo?.trim().toLowerCase() === RELAY_UPDATE_FEED_REPO)
  );
}

export function resolveDesktopUpdateChannel(
  relayDesktop: boolean,
  requestedChannel: DesktopUpdateChannel,
): DesktopUpdateChannel {
  return relayDesktop ? RELAY_DESKTOP_UPDATE_CHANNEL : requestedChannel;
}
