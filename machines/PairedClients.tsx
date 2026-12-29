import type { AccessClientRow } from "@t3tools/client-runtime/access-matrix";
import type { ComponentProps } from "react";

import { AccessState, ClientName } from "./AccessClientsSettings";
import { type SettingsSection, SettingsSearchTarget } from "./settingsLayout";

/** Stands in for upstream's Clients section, inside the Machines page's own fold. */
export function PairedClientsSection({
  id,
  headerAction,
  children,
}: ComponentProps<typeof SettingsSection> & { readonly id: string }) {
  return (
    <SettingsSearchTarget id={id} className="divide-y divide-border/50">
      <div className="px-3 py-2 not-has-[button]:hidden sm:px-4">{headerAction}</div>
      {children}
    </SettingsSearchTarget>
  );
}

/** One line per client. Upstream's table needs a column per environment. */
export function PairedClientsList({
  rows,
  onOpen,
}: {
  readonly rows: ReadonlyArray<AccessClientRow>;
  readonly onOpen: (row: AccessClientRow) => void;
}) {
  return rows.map((row) => (
    <div
      key={row.key}
      data-broadcast-private
      className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2.5 hover:bg-muted/35 sm:px-4"
      onClick={() => onOpen(row)}
    >
      <ClientName row={row} />
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {row.places.map((place) => place.environment.label).join(", ")}
        {row.places.length === 1 && row.places[0] ? (
          <>
            {" · "}
            <AccessState row={row} environment={row.places[0].environment} />
          </>
        ) : null}
      </span>
    </div>
  ));
}
