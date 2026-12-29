import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { SUPPORT_URL } from "../../legalLinks";
import { Button } from "../ui/button";
import { RelayTelemetrySettings } from "./RelayTelemetrySettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";

export function RelaySupportRow() {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Support`}
      description={gt`Report a problem or ask for help with Relay on GitHub.`}
      control={
        <Button
          render={<a href={SUPPORT_URL} target="_blank" rel="noreferrer noopener" />}
          size="sm"
          variant="outline"
        >
          <T>Open issues</T>
        </Button>
      }
    />
  );
}

/** Upstream spreads these over General and Maintenance. */
export function RelayPrivacySection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const subsection = useSettingsSubsection();
  return (
    <SettingsSection {...subsection("privacy-diagnostics")}>
      <RelayTelemetrySettings />
      <SettingsRow
        title={gt`Agent feedback`}
        description={gt`Agent feedback is off in Relay. Agents never send reports or feedback to the T3 team.`}
        control={
          <span className="text-xs font-medium text-muted-foreground">
            <T>Off</T>
          </span>
        }
      />
      <SettingsRow
        {...setting("diagnostics")}
        description={gt`Inspect processes, resource use, and logs, and export a redacted diagnostics report.`}
        control={
          <Button render={<Link to="/settings/diagnostics" />} size="sm" variant="outline">
            <T>Open diagnostics</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
