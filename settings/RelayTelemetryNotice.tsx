import { T } from "gt-react";

import { PRIVACY_POLICY_URL } from "../../legalLinks";

export function RelayTelemetryNotice() {
  return (
    <p className="mt-auto pt-12 text-2xs leading-relaxed text-muted-foreground/70">
      <T>
        Relay collects no telemetry. It sends no product usage data, error reports, or diagnostics
        from this app. Data leaves this device only when you export a file or file a report
        yourself. See the{" "}
        <a
          className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          privacy policy
        </a>
        .
      </T>
    </p>
  );
}
