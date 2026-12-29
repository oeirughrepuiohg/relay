import type {
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryResult,
  ServerTraceDiagnosticsResult,
} from "@t3tools/contracts/server";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, DownloadIcon, ExternalLinkIcon } from "lucide-react";
import { useMemo } from "react";

import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { RELAY_NEW_ISSUE_URL } from "../../legalLinks";
import { useRunningAppVersion } from "../../state/desktopUpdate";
import { Button } from "../ui/button";
import {
  buildDiagnosticsReport,
  diagnosticsChannel,
  diagnosticsReportFilename,
  downloadDiagnosticsReport,
  formatDiagnosticsReport,
} from "./diagnosticsReport";
import { SettingsSection } from "./settingsLayout";

export function DiagnosticsExport({
  trace,
  processes,
  resourceHistory,
}: {
  readonly trace: ServerTraceDiagnosticsResult | null;
  readonly processes: ServerProcessDiagnosticsResult | null;
  readonly resourceHistory: ServerProcessResourceHistoryResult | null;
}) {
  const gt = useGT();
  const version = useRunningAppVersion();
  const report = useMemo(
    () =>
      buildDiagnosticsReport({
        appVersion: version,
        channel: diagnosticsChannel(version),
        surface: isElectron ? "desktop" : "web",
        platform:
          typeof navigator === "undefined" ? "unknown" : (navigator.platform || "unknown"),
        trace: trace
          ? {
              recordCount: trace.recordCount,
              failureCount: trace.failureCount,
              slowSpanCount: trace.slowSpanCount,
              parseErrorCount: trace.parseErrorCount,
              interruptionCount: trace.interruptionCount,
            }
          : null,
        processes: processes
          ? {
              processCount: processes.processCount,
              totalCpuPercent: processes.totalCpuPercent,
              totalRssBytes: processes.totalRssBytes,
            }
          : null,
        resourceHistory: resourceHistory
          ? {
              windowMs: resourceHistory.windowMs,
              bucketMs: resourceHistory.bucketMs,
              sampleIntervalMs: resourceHistory.sampleIntervalMs,
              retainedSampleCount: resourceHistory.retainedSampleCount,
              totalCpuSecondsApprox: resourceHistory.totalCpuSecondsApprox,
            }
          : null,
      }),
    [version, trace, processes, resourceHistory],
  );
  const contents = useMemo(() => formatDiagnosticsReport(report), [report]);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "diagnostics report",
      unavailableMessage: msg("Clipboard API is unavailable while copying diagnostics report."),
      failureMessage: msg("Failed to copy diagnostics report to the clipboard."),
    },
  });

  return (
    <SettingsSection id="diagnostics-export" title={gt`Diagnostics export`}>
      <div className="flex flex-col gap-4 px-4 py-4 sm:px-5">
        <p className="text-xs text-muted-foreground">
          <T>
            Preview and save a redacted report kept on this device. The report uses a safe
            allowlist: app version, platform, and aggregate counts only. Commands, paths, logs,
            hostnames, accounts, and messages are never included.
          </T>
        </p>
        <pre
          aria-label={gt`Redacted diagnostics preview`}
          className="max-h-72 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs whitespace-pre-wrap break-words text-foreground/90"
        >
          {contents}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => downloadDiagnosticsReport(diagnosticsReportFilename(report), contents)}
          >
            <DownloadIcon aria-hidden />
            <T>Export report file</T>
          </Button>
          <Button size="sm" variant="outline" onClick={() => copyToClipboard(contents, undefined)}>
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCopied ? <T>Copied</T> : <T>Copy report</T>}
          </Button>
          <Button
            size="sm"
            variant="outline"
            render={<a href={RELAY_NEW_ISSUE_URL} target="_blank" rel="noreferrer noopener" />}
          >
            <ExternalLinkIcon aria-hidden />
            <T>Report on GitHub</T>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            Opening GitHub is a manual step. Relay never uploads or sends this report. Attach the
            exported file yourself if you want to share it.
          </T>
        </p>
      </div>
    </SettingsSection>
  );
}
