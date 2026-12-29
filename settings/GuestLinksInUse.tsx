import type { ReactNode } from "react";

import { useEnvironments } from "~/state/environments";

/** Guest links need T3 Connect. Without it, Relay shows the switch only where one is already on. */
export function GuestLinksInUse({ children }: { readonly children: ReactNode }) {
  const { environments } = useEnvironments();
  return environments.some(
    (environment) => environment.serverConfig?.settings.guestSharingEnabled === true,
  )
    ? children
    : null;
}
