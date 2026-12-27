import { isRecord, isReservedThemeId } from "@t3tools/shared/themeFile";
import { useSyncExternalStore } from "react";
import {
  readAppearanceModePreference,
  readThemeHalvesRaw,
  refreshTheme,
  subscribeRenderedAppearance,
} from "~/hooks/useTheme";
import {
  canonicalThemePreference,
  CUSTOM_THEMES_STORAGE_KEY,
  getCustomThemes,
  getThemePreviewAppearance,
  invalidateCustomThemes,
  isKnownThemePreference,
  subscribeToCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  type ThemePreferenceMode,
} from "~/themePalette";

export const RELAY_THEME_SYNC_STORAGE_KEY = "relay:theme-sync:v1";
const THEME_STORAGE_KEY = "t3code:theme";
const ACTIVE_POLL_INTERVAL_MS = 30_000;
const IDLE_POLL_INTERVAL_MS = 60_000;
const PUSH_DEBOUNCE_MS = 300;
const MAX_CUSTOM_THEMES = 64;

export interface SyncedThemeState {
  readonly theme: string;
  readonly appearanceMode: ThemePreferenceMode;
  readonly themeHalves: Readonly<{ light?: string; dark?: string }> | null;
  readonly customThemes: ReadonlyArray<Record<string, unknown>>;
}

export interface ThemeSyncRecord {
  readonly version: number;
  readonly enabled: boolean;
  readonly devices: Readonly<Record<string, boolean>>;
  readonly config_revision?: number;
  readonly self_device: string;
  readonly known_devices: ReadonlyArray<string>;
  readonly revision: number;
  readonly updated_at: string | null;
  readonly updated_by: string | null;
  readonly state: SyncedThemeState | null;
}

type PullResult =
  | { status: "unconfigured" }
  | { status: "unsupported" }
  | { status: "offline" }
  | { status: "ok"; record: ThemeSyncRecord };

type PushResult =
  | { status: "unconfigured" }
  | { status: "unsupported" }
  | { status: "offline" }
  | { status: "conflict"; record: ThemeSyncRecord }
  | { status: "ok"; record: ThemeSyncRecord };

type ConfigPatch = {
  enabled?: boolean;
  devices?: Record<string, boolean>;
};

export type ThemeSyncPhase =
  | "loading"
  | "disabled"
  | "device-disabled"
  | "syncing"
  | "synced"
  | "unconfigured"
  | "unsupported"
  | "offline";

export interface ThemeSyncSnapshot {
  readonly available: boolean;
  readonly globalEnabled: boolean;
  readonly thisDeviceEnabled: boolean;
  readonly effectiveEnabled: boolean;
  readonly selfDevice: string | null;
  readonly knownDevices: ReadonlyArray<string>;
  readonly devices: Readonly<Record<string, boolean>>;
  readonly phase: ThemeSyncPhase;
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

interface SyncMeta {
  globalEnabled: boolean;
  thisDeviceEnabled: boolean;
  selfDevice: string | null;
  knownDevices: string[];
  devices: Record<string, boolean>;
  pendingGlobalEnabled: boolean | null;
  pendingDevices: Record<string, boolean>;
  revision: number;
  fingerprint: string;
  dirty: boolean;
  dirtyAt: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

const DEFAULT_META: SyncMeta = {
  globalEnabled: false,
  thisDeviceEnabled: true,
  selfDevice: null,
  knownDevices: [],
  devices: {},
  pendingGlobalEnabled: null,
  pendingDevices: {},
  revision: 0,
  fingerprint: "",
  dirty: false,
  dirtyAt: 0,
  updatedBy: null,
  updatedAt: null,
};

const SERVER_SNAPSHOT: ThemeSyncSnapshot = {
  available: false,
  globalEnabled: false,
  thisDeviceEnabled: true,
  effectiveEnabled: false,
  selfDevice: null,
  knownDevices: [],
  devices: {},
  phase: "disabled",
  revision: 0,
  updatedBy: null,
  updatedAt: null,
};

const snapshotListeners = new Set<() => void>();
let currentPhase: ThemeSyncPhase = "loading";
let cachedSnapshot: ThemeSyncSnapshot | null = null;
let applyingRemote = false;
let syncEpoch = 0;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let taskQueue: Promise<void> = Promise.resolve();
let activeStarted = false;

function hasThemeSyncBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.relayMachines?.themePull === "function" &&
    typeof window.relayMachines?.themePush === "function"
  );
}

function parseBoolMap(raw: unknown): Record<string, boolean> {
  if (!isRecord(raw)) return {};
  const result: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() && typeof value === "boolean") {
      result[key.trim().toLowerCase()] = value;
    }
  }
  return result;
}

function readMeta(): SyncMeta {
  if (typeof window === "undefined") return DEFAULT_META;
  try {
    const raw = window.localStorage.getItem(RELAY_THEME_SYNC_STORAGE_KEY);
    if (!raw) return DEFAULT_META;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return DEFAULT_META;
    const selfDevice =
      typeof parsed.selfDevice === "string" && parsed.selfDevice.trim()
        ? parsed.selfDevice.trim().toLowerCase()
        : null;
    const devices = parseBoolMap(parsed.devices);
    const pendingDevices = parseBoolMap(parsed.pendingDevices);
    const knownDevices = Array.isArray(parsed.knownDevices)
      ? parsed.knownDevices.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    const thisDeviceEnabled =
      typeof parsed.thisDeviceEnabled === "boolean"
        ? parsed.thisDeviceEnabled
        : selfDevice
          ? (pendingDevices[selfDevice] ?? devices[selfDevice] ?? true)
          : true;
    return {
      globalEnabled: parsed.globalEnabled === true,
      thisDeviceEnabled,
      selfDevice,
      knownDevices,
      devices,
      pendingGlobalEnabled:
        typeof parsed.pendingGlobalEnabled === "boolean" ? parsed.pendingGlobalEnabled : null,
      pendingDevices,
      revision:
        typeof parsed.revision === "number" && Number.isInteger(parsed.revision) && parsed.revision >= 0
          ? parsed.revision
          : 0,
      fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : "",
      dirty: parsed.dirty === true,
      dirtyAt: typeof parsed.dirtyAt === "number" && Number.isFinite(parsed.dirtyAt) ? parsed.dirtyAt : 0,
      updatedBy: typeof parsed.updatedBy === "string" ? parsed.updatedBy : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return DEFAULT_META;
  }
}

function writeMeta(meta: SyncMeta): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RELAY_THEME_SYNC_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage write errors so the app remains usable.
  }
}

function isEffectiveEnabled(meta: SyncMeta): boolean {
  return meta.globalEnabled && meta.thisDeviceEnabled;
}

function resolvedDevicesMap(meta: SyncMeta): Record<string, boolean> {
  const merged: Record<string, boolean> = { ...meta.devices, ...meta.pendingDevices };
  if (meta.selfDevice) merged[meta.selfDevice] = meta.thisDeviceEnabled;
  return merged;
}

function derivePhase(meta: SyncMeta, rawPhase: ThemeSyncPhase): ThemeSyncPhase {
  if (rawPhase === "unconfigured" || rawPhase === "unsupported" || rawPhase === "offline") {
    return rawPhase;
  }
  if (!meta.globalEnabled) return rawPhase === "loading" ? "loading" : "disabled";
  if (!meta.thisDeviceEnabled) return "device-disabled";
  if (rawPhase === "syncing" || rawPhase === "loading") return "syncing";
  return meta.revision > 0 ? "synced" : "syncing";
}

function buildSnapshot(): ThemeSyncSnapshot {
  const available = hasThemeSyncBridge();
  const meta = readMeta();
  const devices = resolvedDevicesMap(meta);
  const globalEnabled = meta.pendingGlobalEnabled ?? meta.globalEnabled;
  const effectiveEnabled = globalEnabled && meta.thisDeviceEnabled;
  const phase = derivePhase({ ...meta, globalEnabled }, currentPhase);
  if (
    cachedSnapshot &&
    cachedSnapshot.available === available &&
    cachedSnapshot.globalEnabled === globalEnabled &&
    cachedSnapshot.thisDeviceEnabled === meta.thisDeviceEnabled &&
    cachedSnapshot.effectiveEnabled === effectiveEnabled &&
    cachedSnapshot.selfDevice === meta.selfDevice &&
    cachedSnapshot.phase === phase &&
    cachedSnapshot.revision === meta.revision &&
    cachedSnapshot.updatedBy === meta.updatedBy &&
    cachedSnapshot.updatedAt === meta.updatedAt &&
    JSON.stringify(cachedSnapshot.knownDevices) === JSON.stringify(meta.knownDevices) &&
    JSON.stringify(cachedSnapshot.devices) === JSON.stringify(devices)
  ) {
    return cachedSnapshot;
  }
  cachedSnapshot = {
    available,
    globalEnabled,
    thisDeviceEnabled: meta.thisDeviceEnabled,
    effectiveEnabled,
    selfDevice: meta.selfDevice,
    knownDevices: meta.knownDevices,
    devices,
    phase,
    revision: meta.revision,
    updatedBy: meta.updatedBy,
    updatedAt: meta.updatedAt,
  };
  return cachedSnapshot;
}

function emitSnapshot(): void {
  cachedSnapshot = null;
  for (const listener of snapshotListeners) listener();
}

function setPhase(nextPhase: ThemeSyncPhase): void {
  if (currentPhase === nextPhase) return;
  currentPhase = nextPhase;
  emitSnapshot();
}

function normalizeHalves(
  raw: { light?: unknown; dark?: unknown } | null | undefined,
): Readonly<{ light?: string; dark?: string }> | null {
  if (!raw || typeof raw !== "object") return null;
  const halves: { light?: string; dark?: string } = {};
  if (typeof raw.light === "string" && raw.light.trim()) halves.light = raw.light.trim();
  if (typeof raw.dark === "string" && raw.dark.trim()) halves.dark = raw.dark.trim();
  return halves.light !== undefined || halves.dark !== undefined ? halves : null;
}

function sanitizeCustomThemes(raw: ReadonlyArray<unknown>): ReadonlyArray<Record<string, unknown>> {
  const result: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = item.id;
    const label = item.label;
    const appearance = item.appearance;
    const colors = item.colors;
    if (typeof id !== "string" || !id || isReservedThemeId(id) || seen.has(id)) continue;
    if (typeof label !== "string" || !label.trim()) continue;
    if (appearance !== "light" && appearance !== "dark") continue;
    if (!isRecord(colors)) continue;
    seen.add(id);
    result.push({ ...item });
    if (result.length >= MAX_CUSTOM_THEMES) break;
  }
  return result;
}

export function readLocalThemeState(): SyncedThemeState {
  let rawTheme: string | null = null;
  try {
    rawTheme = typeof window !== "undefined" ? window.localStorage.getItem(THEME_STORAGE_KEY) : null;
  } catch {
    rawTheme = null;
  }
  const theme =
    rawTheme !== null && isKnownThemePreference(rawTheme)
      ? canonicalThemePreference(rawTheme)
      : rawTheme?.trim() || "system";
  const appearanceMode = readAppearanceModePreference(theme);
  const themeHalves = normalizeHalves(readThemeHalvesRaw());
  const customThemes = getCustomThemes().map((item) => ({ ...item }) as Record<string, unknown>);
  return { theme, appearanceMode, themeHalves, customThemes };
}

export function themeStateFingerprint(state: SyncedThemeState): string {
  return JSON.stringify({
    theme: state.theme,
    appearanceMode: state.appearanceMode,
    themeHalves: normalizeHalves(state.themeHalves),
    customThemes: state.customThemes,
  });
}

function mergeInitialCustomThemes(
  remote: SyncedThemeState,
  local: SyncedThemeState,
): { merged: SyncedThemeState; hadLocalAdditions: boolean } {
  const remoteThemes = sanitizeCustomThemes(remote.customThemes);
  const remoteIds = new Set(remoteThemes.map((t) => String(t.id)));
  const extras: Record<string, unknown>[] = [];
  for (const item of sanitizeCustomThemes(local.customThemes)) {
    const id = String(item.id);
    if (remoteIds.has(id)) continue;
    if (remoteThemes.length + extras.length >= MAX_CUSTOM_THEMES) break;
    remoteIds.add(id);
    extras.push(item);
  }
  return {
    merged: {
      theme: remote.theme,
      appearanceMode: remote.appearanceMode,
      themeHalves: normalizeHalves(remote.themeHalves),
      customThemes: [...remoteThemes, ...extras],
    },
    hadLocalAdditions: extras.length > 0,
  };
}

function metaWithRecordConfig(meta: SyncMeta, record: ThemeSyncRecord): SyncMeta {
  const selfDevice = record.self_device.trim().toLowerCase();
  const remoteDevices = parseBoolMap(record.devices);
  const thisDeviceEnabled =
    meta.pendingDevices[selfDevice] ?? remoteDevices[selfDevice] ?? true;
  const globalEnabled = meta.pendingGlobalEnabled ?? record.enabled;
  const nextEffective = globalEnabled && thisDeviceEnabled;
  const knownDevices = Array.from(
    new Set([
      ...record.known_devices.map((name) => name.trim().toLowerCase()),
      ...Object.keys(remoteDevices),
      selfDevice,
    ]),
  ).sort();

  return {
    ...meta,
    globalEnabled,
    thisDeviceEnabled,
    selfDevice,
    knownDevices,
    devices: remoteDevices,
    // Reset sync cursor whenever effective syncing turns off so re-enabling cleanly re-joins.
    revision: nextEffective ? meta.revision : 0,
    fingerprint: nextEffective ? meta.fingerprint : "",
    dirty: nextEffective ? meta.dirty : false,
    dirtyAt: nextEffective ? meta.dirtyAt : 0,
    updatedBy: record.updated_by,
    updatedAt: record.updated_at,
  };
}

function applyRemoteThemeState(state: SyncedThemeState, record: ThemeSyncRecord): string {
  const sanitizedCustom = sanitizeCustomThemes(state.customThemes);
  const normalizedHalves = normalizeHalves(state.themeHalves);
  applyingRemote = true;
  try {
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify(sanitizedCustom));
    invalidateCustomThemes();
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, state.appearanceMode);
    window.localStorage.setItem(
      THEME_FOLLOW_SYSTEM_STORAGE_KEY,
      state.appearanceMode === "system" ? "true" : "false",
    );
    if (normalizedHalves === null) {
      window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify(normalizedHalves));
    }
    window.localStorage.setItem(THEME_STORAGE_KEY, state.theme);
    const appliedFingerprint = themeStateFingerprint(readLocalThemeState());
    const synced = metaWithRecordConfig(readMeta(), record);
    writeMeta({
      ...synced,
      revision: record.revision,
      fingerprint: appliedFingerprint,
      dirty: false,
      dirtyAt: 0,
    });
    refreshTheme({ preservePreview: true });
    return appliedFingerprint;
  } finally {
    applyingRemote = false;
  }
}

async function pullRemote(): Promise<PullResult> {
  const api = window.relayMachines;
  if (!api?.themePull) return { status: "unconfigured" };
  try {
    return JSON.parse(await api.themePull()) as PullResult;
  } catch {
    return { status: "offline" };
  }
}

async function pushRemote(payload: {
  state?: SyncedThemeState;
  expectedRevision?: number;
  config?: ConfigPatch;
}): Promise<PushResult> {
  const api = window.relayMachines;
  if (!api?.themePush) return { status: "unconfigured" };
  try {
    return JSON.parse(await api.themePush(JSON.stringify(payload))) as PushResult;
  } catch {
    return { status: "offline" };
  }
}

function enqueueTask(work: () => Promise<void>): Promise<void> {
  const next = taskQueue.then(work, work);
  taskQueue = next.catch(() => undefined);
  return next;
}

function scheduleNextPoll(): void {
  if (!activeStarted) return;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (currentPhase === "unconfigured") return;
  const meta = readMeta();
  const delay = isEffectiveEnabled(meta) ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!document.hidden) void reconcileWithHub();
    else scheduleNextPoll();
  }, delay);
}

function handleTerminalUnavailable(status: "unconfigured" | "unsupported"): void {
  currentPhase = status;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  emitSnapshot();
}

async function flushPendingConfig(
  meta: SyncMeta,
  record: ThemeSyncRecord,
  epoch: number,
): Promise<ThemeSyncRecord | null> {
  const selfDevice = record.self_device.trim().toLowerCase();
  const pendingDevices = { ...meta.pendingDevices };
  if (meta.selfDevice === null && meta.thisDeviceEnabled === false) {
    pendingDevices[selfDevice] = false;
  }
  const hasGlobal = meta.pendingGlobalEnabled !== null;
  const hasDevices = Object.keys(pendingDevices).length > 0;
  if (!hasGlobal && !hasDevices) return record;

  const config: ConfigPatch = {
    ...(hasGlobal ? { enabled: meta.pendingGlobalEnabled! } : {}),
    ...(hasDevices ? { devices: pendingDevices } : {}),
  };
  const pushed = await pushRemote({ config });
  if (epoch !== syncEpoch) return null;
  if (pushed.status === "ok") {
    const nextMeta = metaWithRecordConfig(
      { ...readMeta(), pendingGlobalEnabled: null, pendingDevices: {} },
      pushed.record,
    );
    writeMeta(nextMeta);
    emitSnapshot();
    return pushed.record;
  }
  if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
    handleTerminalUnavailable(pushed.status);
    return null;
  }
  setPhase("offline");
  return null;
}

async function adoptOrMergeInitial(record: ThemeSyncRecord, epoch: number): Promise<void> {
  if (epoch !== syncEpoch) return;
  const meta = readMeta();
  if (!isEffectiveEnabled(meta)) return;

  const local = readLocalThemeState();
  if (record.revision === 0 || record.state === null) {
    const pushed = await pushRemote({ state: local, expectedRevision: 0 });
    if (epoch !== syncEpoch) return;
    if (pushed.status === "ok") {
      const updated = metaWithRecordConfig(readMeta(), pushed.record);
      writeMeta({
        ...updated,
        revision: pushed.record.revision,
        fingerprint: themeStateFingerprint(local),
        dirty: false,
        dirtyAt: 0,
      });
      currentPhase = "synced";
      emitSnapshot();
      return;
    }
    if (pushed.status === "conflict") {
      const updated = metaWithRecordConfig(readMeta(), pushed.record);
      writeMeta(updated);
      if (!isEffectiveEnabled(updated)) {
        currentPhase = updated.globalEnabled ? "device-disabled" : "disabled";
        emitSnapshot();
        return;
      }
      if (pushed.record.state !== null) {
        await adoptOrMergeInitial(pushed.record, epoch);
      }
      return;
    }
    if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
      handleTerminalUnavailable(pushed.status);
      return;
    }
    writeMeta({ ...readMeta(), dirty: true, dirtyAt: Date.now() });
    setPhase("offline");
    return;
  }

  const { merged, hadLocalAdditions } = mergeInitialCustomThemes(record.state, local);
  applyRemoteThemeState(merged, record);
  if (!hadLocalAdditions) {
    currentPhase = "synced";
    emitSnapshot();
    return;
  }

  // Push back local-only custom themes preserved during first-time opt-in.
  const pushed = await pushRemote({ state: merged, expectedRevision: record.revision });
  if (epoch !== syncEpoch) return;
  if (pushed.status === "ok") {
    const updated = metaWithRecordConfig(readMeta(), pushed.record);
    writeMeta({
      ...updated,
      revision: pushed.record.revision,
      fingerprint: themeStateFingerprint(readLocalThemeState()),
      dirty: false,
      dirtyAt: 0,
    });
    currentPhase = "synced";
    emitSnapshot();
    return;
  }
  if (pushed.status === "conflict") {
    const updated = metaWithRecordConfig(readMeta(), pushed.record);
    writeMeta(updated);
    if (!isEffectiveEnabled(updated)) {
      currentPhase = updated.globalEnabled ? "device-disabled" : "disabled";
      emitSnapshot();
      return;
    }
    if (pushed.record.state !== null) {
      const retry = mergeInitialCustomThemes(pushed.record.state, readLocalThemeState());
      applyRemoteThemeState(retry.merged, pushed.record);
      if (retry.hadLocalAdditions) {
        writeMeta({ ...readMeta(), dirty: true, dirtyAt: Date.now() });
      }
    }
    currentPhase = "synced";
    emitSnapshot();
    return;
  }
  if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
    handleTerminalUnavailable(pushed.status);
    return;
  }
  writeMeta({ ...readMeta(), dirty: true, dirtyAt: Date.now() });
  setPhase("offline");
}

function reconcileWithHub(): Promise<void> {
  const epoch = syncEpoch;
  return enqueueTask(async () => {
    try {
      if (epoch !== syncEpoch) return;
      if (getThemePreviewAppearance() !== null) return;

      const pulled = await pullRemote();
      if (epoch !== syncEpoch) return;

      if (pulled.status === "unconfigured" || pulled.status === "unsupported") {
        handleTerminalUnavailable(pulled.status);
        return;
      }
      if (pulled.status === "offline") {
        setPhase("offline");
        return;
      }

      let record = pulled.record;
      const flushed = await flushPendingConfig(readMeta(), record, epoch);
      if (flushed === null || epoch !== syncEpoch) return;
      record = flushed;

      const latestMeta = metaWithRecordConfig(readMeta(), record);
      writeMeta(latestMeta);

      if (!latestMeta.globalEnabled) {
        currentPhase = "disabled";
        emitSnapshot();
        return;
      }
      if (!latestMeta.thisDeviceEnabled) {
        currentPhase = "device-disabled";
        emitSnapshot();
        return;
      }

      // First sync on this desktop (or hub was reset to revision 0).
      if (latestMeta.revision === 0 || record.revision === 0 || record.state === null) {
        await adoptOrMergeInitial(record, epoch);
        return;
      }

      if (record.revision > latestMeta.revision) {
        const remoteUpdatedMs = record.updated_at ? Date.parse(record.updated_at) : 0;
        if (latestMeta.dirty && latestMeta.dirtyAt > remoteUpdatedMs) {
          const local = readLocalThemeState();
          const pushed = await pushRemote({ state: local });
          if (epoch !== syncEpoch) return;
          if (pushed.status === "ok") {
            const updated = metaWithRecordConfig(readMeta(), pushed.record);
            writeMeta({
              ...updated,
              revision: pushed.record.revision,
              fingerprint: themeStateFingerprint(local),
              dirty: false,
              dirtyAt: 0,
            });
            currentPhase = "synced";
            emitSnapshot();
            return;
          }
          if (pushed.status === "conflict") {
            const updated = metaWithRecordConfig(readMeta(), pushed.record);
            writeMeta(updated);
            if (!isEffectiveEnabled(updated)) {
              currentPhase = updated.globalEnabled ? "device-disabled" : "disabled";
              emitSnapshot();
              return;
            }
          }
          setPhase("offline");
          return;
        }
        applyRemoteThemeState(record.state, record);
        currentPhase = "synced";
        emitSnapshot();
        return;
      }

      // Same revision: flush any pending offline edit.
      const local = readLocalThemeState();
      const localFp = themeStateFingerprint(local);
      if (latestMeta.dirty || (latestMeta.fingerprint && localFp !== latestMeta.fingerprint)) {
        const pushed = await pushRemote({ state: local, expectedRevision: record.revision });
        if (epoch !== syncEpoch) return;
        if (pushed.status === "ok") {
          const updated = metaWithRecordConfig(readMeta(), pushed.record);
          writeMeta({
            ...updated,
            revision: pushed.record.revision,
            fingerprint: localFp,
            dirty: false,
            dirtyAt: 0,
          });
          currentPhase = "synced";
          emitSnapshot();
          return;
        }
        if (pushed.status === "conflict") {
          const updated = metaWithRecordConfig(readMeta(), pushed.record);
          writeMeta(updated);
          if (!isEffectiveEnabled(updated)) {
            currentPhase = updated.globalEnabled ? "device-disabled" : "disabled";
            emitSnapshot();
            return;
          }
          if (pushed.record.state !== null) {
            applyRemoteThemeState(pushed.record.state, pushed.record);
          }
          currentPhase = "synced";
          emitSnapshot();
          return;
        }
        if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
          handleTerminalUnavailable(pushed.status);
          return;
        }
        setPhase("offline");
        return;
      }

      currentPhase = "synced";
      emitSnapshot();
    } finally {
      scheduleNextPoll();
    }
  });
}

function pushLocalChange(): Promise<void> {
  const epoch = syncEpoch;
  return enqueueTask(async () => {
    const meta = readMeta();
    if (epoch !== syncEpoch || !isEffectiveEnabled(meta)) return;
    if (getThemePreviewAppearance() !== null) return;

    const local = readLocalThemeState();
    const fp = themeStateFingerprint(local);
    if (fp === meta.fingerprint && !meta.dirty) return;

    const pushed = await pushRemote({ state: local });
    if (epoch !== syncEpoch) return;
    if (pushed.status === "ok") {
      const updated = metaWithRecordConfig(readMeta(), pushed.record);
      writeMeta({
        ...updated,
        revision: pushed.record.revision,
        fingerprint: fp,
        dirty: false,
        dirtyAt: 0,
      });
      currentPhase = "synced";
      emitSnapshot();
      return;
    }
    if (pushed.status === "conflict") {
      const updated = metaWithRecordConfig(readMeta(), pushed.record);
      writeMeta(updated);
      currentPhase = !updated.globalEnabled
        ? "disabled"
        : !updated.thisDeviceEnabled
          ? "device-disabled"
          : "synced";
      emitSnapshot();
      return;
    }
    if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
      handleTerminalUnavailable(pushed.status);
      return;
    }
    setPhase("offline");
  });
}

function schedulePushForLocalChange(): void {
  if (applyingRemote) return;
  if (getThemePreviewAppearance() !== null) return;
  const meta = readMeta();
  if (!isEffectiveEnabled(meta)) return;

  const local = readLocalThemeState();
  const fp = themeStateFingerprint(local);
  if (fp === meta.fingerprint) return;

  writeMeta({ ...meta, dirty: true, dirtyAt: Date.now() });
  if (pushTimer !== null) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void pushLocalChange();
  }, PUSH_DEBOUNCE_MS);
}

export function setRelayThemeSyncGlobalEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  syncEpoch += 1;
  if (pushTimer !== null) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  const prev = readMeta();
  const nextEffective = enabled && prev.thisDeviceEnabled;
  writeMeta({
    ...prev,
    globalEnabled: enabled,
    pendingGlobalEnabled: enabled,
    ...(nextEffective ? {} : { revision: 0, fingerprint: "", dirty: false, dirtyAt: 0 }),
  });
  currentPhase = !enabled ? "disabled" : prev.thisDeviceEnabled ? "syncing" : "device-disabled";
  emitSnapshot();

  const epoch = syncEpoch;
  void enqueueTask(async () => {
    const pushed = await pushRemote({ config: { enabled } });
    if (epoch !== syncEpoch) return;
    if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
      writeMeta({ ...readMeta(), globalEnabled: false, pendingGlobalEnabled: null });
      handleTerminalUnavailable(pushed.status);
      return;
    }
    if (pushed.status === "offline") {
      setPhase("offline");
      return;
    }
    if (pushed.status === "ok") {
      const updated = metaWithRecordConfig(
        { ...readMeta(), pendingGlobalEnabled: null },
        pushed.record,
      );
      writeMeta(updated);
      if (!updated.globalEnabled) {
        currentPhase = "disabled";
        emitSnapshot();
      } else if (!updated.thisDeviceEnabled) {
        currentPhase = "device-disabled";
        emitSnapshot();
      } else {
        await adoptOrMergeInitial(pushed.record, epoch);
      }
      scheduleNextPoll();
    }
  });
}

export function setRelayThemeSyncDeviceEnabled(device: string | null, enabled: boolean): void {
  if (typeof window === "undefined") return;
  const prev = readMeta();
  const target = (device ?? prev.selfDevice)?.trim().toLowerCase() || null;
  const isSelf = target === null || target === prev.selfDevice;

  if (isSelf) {
    syncEpoch += 1;
    if (pushTimer !== null) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
  }

  const nextPendingDevices = { ...prev.pendingDevices };
  const nextDevices = { ...prev.devices };
  if (target) {
    nextPendingDevices[target] = enabled;
    nextDevices[target] = enabled;
  }
  const nextThisDeviceEnabled = isSelf ? enabled : prev.thisDeviceEnabled;
  const nextEffective = prev.globalEnabled && nextThisDeviceEnabled;

  writeMeta({
    ...prev,
    thisDeviceEnabled: nextThisDeviceEnabled,
    devices: nextDevices,
    pendingDevices: nextPendingDevices,
    ...(isSelf && !nextEffective ? { revision: 0, fingerprint: "", dirty: false, dirtyAt: 0 } : {}),
  });
  if (isSelf && prev.globalEnabled) {
    currentPhase = enabled ? "syncing" : "device-disabled";
  }
  emitSnapshot();

  const epoch = syncEpoch;
  void enqueueTask(async () => {
    let resolvedTarget = target;
    if (!resolvedTarget) {
      const pulled = await pullRemote();
      if (isSelf && epoch !== syncEpoch) return;
      if (pulled.status === "unconfigured" || pulled.status === "unsupported") {
        handleTerminalUnavailable(pulled.status);
        return;
      }
      if (pulled.status === "offline") {
        setPhase("offline");
        return;
      }
      resolvedTarget = pulled.record.self_device.trim().toLowerCase();
    }

    const pushed = await pushRemote({ config: { devices: { [resolvedTarget]: enabled } } });
    if (isSelf && epoch !== syncEpoch) return;
    if (pushed.status === "unconfigured" || pushed.status === "unsupported") {
      handleTerminalUnavailable(pushed.status);
      return;
    }
    if (pushed.status === "offline") {
      setPhase("offline");
      return;
    }
    if (pushed.status === "ok") {
      const cur = readMeta();
      const remainingPending = { ...cur.pendingDevices };
      delete remainingPending[resolvedTarget];
      const updated = metaWithRecordConfig(
        { ...cur, pendingDevices: remainingPending },
        pushed.record,
      );
      writeMeta(updated);
      if (isSelf) {
        if (!updated.globalEnabled) {
          currentPhase = "disabled";
          emitSnapshot();
        } else if (!updated.thisDeviceEnabled) {
          currentPhase = "device-disabled";
          emitSnapshot();
        } else {
          await adoptOrMergeInitial(pushed.record, epoch);
        }
      } else {
        emitSnapshot();
      }
      scheduleNextPoll();
    }
  });
}

export function refreshRelayThemeSync(): void {
  if (typeof window === "undefined" || !hasThemeSyncBridge()) return;
  void reconcileWithHub();
}

export function startRelayThemeSync(): () => void {
  if (typeof window === "undefined" || !hasThemeSyncBridge()) return () => {};
  if (activeStarted) return () => {};
  activeStarted = true;

  const handleLocalChange = () => {
    schedulePushForLocalChange();
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key === RELAY_THEME_SYNC_STORAGE_KEY || event.key === null) {
      const meta = readMeta();
      if (!isEffectiveEnabled(meta) && pushTimer !== null) {
        clearTimeout(pushTimer);
        pushTimer = null;
      }
      currentPhase = derivePhase(meta, currentPhase === "loading" ? "disabled" : currentPhase);
      emitSnapshot();
    }
  };

  const handleResume = () => {
    if (document.hidden) return;
    if (currentPhase !== "unconfigured") void reconcileWithHub();
  };

  const handleOnline = () => {
    if (currentPhase !== "unconfigured") void reconcileWithHub();
  };

  const unsubAppearance = subscribeRenderedAppearance(handleLocalChange);
  const unsubCustomThemes = subscribeToCustomThemes(handleLocalChange);
  window.addEventListener("storage", handleStorage);
  window.addEventListener("focus", handleResume);
  window.addEventListener("online", handleOnline);
  document.addEventListener("visibilitychange", handleResume);

  currentPhase = "loading";
  emitSnapshot();
  void reconcileWithHub();

  return () => {
    activeStarted = false;
    syncEpoch += 1;
    currentPhase = "loading";
    cachedSnapshot = null;
    if (pushTimer !== null) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    unsubAppearance();
    unsubCustomThemes();
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener("focus", handleResume);
    window.removeEventListener("online", handleOnline);
    document.removeEventListener("visibilitychange", handleResume);
  };
}

function subscribeSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

export function useRelayThemeSync(): ThemeSyncSnapshot & {
  readonly setGlobalEnabled: (enabled: boolean) => void;
  readonly setDeviceEnabled: (device: string | null, enabled: boolean) => void;
  readonly refresh: () => void;
} {
  const snapshot = useSyncExternalStore(
    subscribeSnapshot,
    buildSnapshot,
    () => SERVER_SNAPSHOT,
  );
  return {
    ...snapshot,
    setGlobalEnabled: setRelayThemeSyncGlobalEnabled,
    setDeviceEnabled: setRelayThemeSyncDeviceEnabled,
    refresh: refreshRelayThemeSync,
  };
}
