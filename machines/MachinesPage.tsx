import { useLocation } from "@tanstack/react-router";
import {
  Children,
  type ComponentProps,
  createContext,
  isValidElement,
  type ReactNode,
  use,
  useState,
} from "react";

import { usePrimaryEnvironment } from "~/state/environments";
import { isElectron } from "../../env";
import { isMacPlatform } from "../../lib/utils";
import { CloudAgentsRow } from "../mcp/CloudAgents";
import { openUseInAnotherApp } from "../mcp/useInAnotherAppDialogStore";
import { ALL_CLIENTS_SECTION_ID } from "./AccessClientsSettings";
import { AccessSettingsSection } from "./AccessSettingsSection";
import { KeepRunningInTrayRow } from "./LabsSettingsPanel";
import { LoadBalancingSettings } from "./LoadBalancingSettings";
import { LocalEnvironmentSetting } from "./LocalEnvironmentSetting";
import { MachinesUnifiedView, type MachinesUnifiedViewProps } from "./MachineConnections";
import { PullRequestRoutingSettings } from "./PullRequestRoutingSettings";
import type { SettingsSection } from "./settingsLayout";
import { SharedThreadsSettings } from "./SharedThreadsSettings";

type SectionProps = ComponentProps<typeof SettingsSection>;

/** What the page knows about every machine. This device's own section shows it. */
type PageProps = Omit<
  MachinesUnifiedViewProps,
  | "primaryEnvironment"
  | "topologyView"
  | "localServerContent"
  | "localServerAdvanced"
  | "localServerTitleAction"
  | "initialHashTarget"
  | "routingAndSharing"
> & {
  readonly loadBalancingEnvironments: ComponentProps<typeof LoadBalancingSettings>["environments"];
  readonly children: ReactNode;
};

const MachinesPageContext = createContext<PageProps | null>(null);

/** Where links from upstream's Sharing & access page land. */
export const MACHINES_SEARCH_FALLBACKS = {
  "authorized-clients": ALL_CLIENTS_SECTION_ID,
  "create-pairing-link": "remote-environments",
};

const useHashTarget = () => useLocation({ select: (location) => location.hash.replace(/^#/, "") });

/** The list is the page's main view. A link to a setting opens it, because the map has none. */
export function usePickedMachinesView() {
  const picked = useState<"map" | "list" | null>("list");
  const hashTarget = useHashTarget();
  const [lastHash, setLastHash] = useState("");
  if (lastHash !== hashTarget) {
    setLastHash(hashTarget);
    if (hashTarget) picked[1]("list");
  }
  return picked;
}

/**
 * Stands in for upstream's Environments section, and takes the same props. Upstream's settings for
 * this device come in as `localServer`; the `LocalServerSection` in them draws the page.
 */
export function MachinesPage({
  localServer,
  ...page
}: PageProps & Partial<SectionProps> & { readonly localServer: ReactNode }) {
  return <MachinesPageContext value={page}>{localServer}</MachinesPageContext>;
}

/** Keys of the rows upstream passes in, as `Children.toArray` reports them. */
const LOCAL_ROWS_IN_VIEW = new Set([".$policy", ".$update", ".$network"]);

/** This device's section, in the place and with the props of upstream's own. */
export function LocalServerSection({ headerAction, children }: Partial<SectionProps>) {
  const page = use(MachinesPageContext);
  const hashTarget = useHashTarget();
  const primary = usePrimaryEnvironment();
  if (page === null) return null;
  const { loadBalancingEnvironments, children: topology, ...view } = page;
  // The rows people come for stay in view, an available update included. The rest is Advanced.
  const rows = Children.toArray(children);
  const inView = (row: (typeof rows)[number]) =>
    isValidElement(row) && LOCAL_ROWS_IN_VIEW.has(String(row.key));
  return (
    <>
      <MachinesUnifiedView
        {...view}
        primaryEnvironment={primary}
        topologyView={topology}
        localServerContent={
          <>
            {window.desktopBridge ? <LocalEnvironmentSetting /> : null}
            {rows.filter(inView)}
            {primary ? (
              <CloudAgentsRow onConnect={() => openUseInAnotherApp(primary.environmentId)} />
            ) : null}
          </>
        }
        localServerAdvanced={
          <>
            {isElectron && !isMacPlatform(navigator.platform) ? <KeepRunningInTrayRow /> : null}
            {rows.filter((row) => !inView(row))}
          </>
        }
        localServerTitleAction={headerAction}
        initialHashTarget={hashTarget}
        routingAndSharing={
          <>
            <LoadBalancingSettings environments={loadBalancingEnvironments} />
            <PullRequestRoutingSettings environments={loadBalancingEnvironments} />
            <AccessSettingsSection />
          </>
        }
      />
      {primary?.connection.phase === "connected" ? (
        <SharedThreadsSettings environmentId={primary.environmentId} />
      ) : null}
    </>
  );
}
