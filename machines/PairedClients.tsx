import type { AccessClientRow } from "@t3tools/client-runtime/access-matrix";
import { T } from "gt-react";
import type { ComponentProps } from "react";

import { AccessState, ClientName } from "./AccessClientsSettings";
import { type SettingsSection, SettingsSearchTarget } from "./settingsLayout";

/** Stands in for upstream's Clients section, as a part of the machines list. */
export function PairedClientsSection({
  id,
  headerAction,
  children,
}: ComponentProps<typeof SettingsSection> & { readonly id: string }) {
  return (
    <SettingsSearchTarget id={id} className="divide-y divide-border/50">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/25 px-3 py-2 text-xs font-medium text-muted-foreground sm:px-4">
        <T>Paired devices &amp; links</T>
        {headerAction}
      </div>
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
