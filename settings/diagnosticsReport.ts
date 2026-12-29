export interface DiagnosticsReportInput {
  readonly appVersion: string;
  readonly channel: string;
  readonly surface: "desktop" | "web";
  readonly platform: string;
  readonly trace: {
    readonly recordCount: number;
    readonly failureCount: number;
    readonly slowSpanCount: number;
    readonly parseErrorCount: number;
    readonly interruptionCount: number;
  } | null;
  readonly processes: {
    readonly processCount: number;
    readonly totalCpuPercent: number;
    readonly totalRssBytes: number;
  } | null;
  readonly resourceHistory: {
    readonly windowMs: number;
    readonly bucketMs: number;
    readonly sampleIntervalMs: number;
    readonly retainedSampleCount: number;
    readonly totalCpuSecondsApprox: number;
  } | null;
}

export interface DiagnosticsReport {
  readonly format: "relay-diagnostics-v1";
  readonly generatedAt: string;
  readonly app: {
    readonly version: string;
    readonly channel: string;
    readonly surface: "desktop" | "web";
    readonly platform: string;
  };
  readonly trace: DiagnosticsReportInput["trace"];
  readonly processes: DiagnosticsReportInput["processes"];
  readonly resourceHistory: DiagnosticsReportInput["resourceHistory"];
}

const SAFE_TEXT_CHARACTERS = /[^A-Za-z0-9 ._+()-]/gu;
const MAX_LABEL_LENGTH = 80;

function safeLabel(value: string, maxLength = MAX_LABEL_LENGTH): string {
  const raw = typeof value === "string" ? value : "";
  const sanitized = raw
    .replaceAll(/\s+/gu, " ")
    .replaceAll(SAFE_TEXT_CHARACTERS, "?")
    .trim()
    .slice(0, maxLength);
  return sanitized === "" ? "unknown" : sanitized;
}

function safeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function safeDecimal(value: number, digits = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(Math.max(0, value) * factor) / factor;
}

/** A stable channel label from a version string, never free-form text. */
export function diagnosticsChannel(version: string): string {
  return /-(nightly|preview|beta|dev)\./iu.exec(version)?.[1]?.toLowerCase() ?? "stable";
}

/**
 * Builds a redacted report from an explicit allowlist. Only version, platform, and aggregate
 * numbers are copied from the input, so commands, paths, logs, hosts, and messages cannot leak.
 */
export function buildDiagnosticsReport(
  input: DiagnosticsReportInput,
  generatedAt: string = new Date().toISOString(),
): DiagnosticsReport {
  const parsedTime = Date.parse(generatedAt);
  const generated = new Date(Number.isFinite(parsedTime) ? parsedTime : 0).toISOString();
  return {
    format: "relay-diagnostics-v1",
    generatedAt: generated,
    app: {
      version: safeLabel(input.appVersion),
      channel: safeLabel(input.channel, 24),
      surface: input.surface === "desktop" ? "desktop" : "web",
      platform: safeLabel(input.platform),
    },
    trace: input.trace
      ? {
          recordCount: safeCount(input.trace.recordCount),
          failureCount: safeCount(input.trace.failureCount),
          slowSpanCount: safeCount(input.trace.slowSpanCount),
          parseErrorCount: safeCount(input.trace.parseErrorCount),
          interruptionCount: safeCount(input.trace.interruptionCount),
        }
      : null,
    processes: input.processes
      ? {
          processCount: safeCount(input.processes.processCount),
          totalCpuPercent: safeDecimal(input.processes.totalCpuPercent),
          totalRssBytes: safeCount(input.processes.totalRssBytes),
        }
      : null,
    resourceHistory: input.resourceHistory
      ? {
          windowMs: safeCount(input.resourceHistory.windowMs),
          bucketMs: safeCount(input.resourceHistory.bucketMs),
          sampleIntervalMs: safeCount(input.resourceHistory.sampleIntervalMs),
          retainedSampleCount: safeCount(input.resourceHistory.retainedSampleCount),
          totalCpuSecondsApprox: safeDecimal(input.resourceHistory.totalCpuSecondsApprox),
        }
      : null,
  };
}

export function formatDiagnosticsReport(report: DiagnosticsReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function diagnosticsReportFilename(report: DiagnosticsReport): string {
  const version = report.app.version.replaceAll(/[^A-Za-z0-9._-]/gu, "-");
  const timestamp = report.generatedAt.replaceAll(/[^0-9A-Za-z]/gu, "");
  return `relay-diagnostics-${version}-${timestamp}.json`;
}

export function downloadDiagnosticsReport(filename: string, contents: string): void {
  const blob = new Blob([contents], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
