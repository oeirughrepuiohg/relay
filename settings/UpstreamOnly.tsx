import type { ReactNode } from "react";

import { IS_RELAY_BUILD } from "~/branding";

/** Upstream settings that Relay leaves out. They stay in upstream's files, and are never mounted. */
export function UpstreamOnly({ children }: { readonly children: ReactNode }) {
  return IS_RELAY_BUILD ? null : children;
}
