// Desktop settings persisted in `userData/state.json` (never the API key, see
// main/secrets.ts). The model fields feed the same `ModelSettings` the VS Code
// extension derives from `nerve.agent.model.*`, so the composer picker logic is
// shared unchanged.

import type { UiMode } from "@laji/client-core/shared/model";
import type { ModelSettings } from "@laji/client-core/shared/models";

import { displayLabelForEntry, profileIdFromId, type UserModelEntry } from "./user-models";

export type ThemePreference = "system" | "light" | "dark";

export type Locale = "zh-CN" | "en";

/** Desktop uses the Laji interaction skin only; persisted for migration from older state.json. */
export type UiStyle = "laji";

export interface DesktopSettings {
  /** Deprecated: models are managed in Agent Console; kept for state.json migration only. */
  models: UserModelEntry[];
  /** Legacy fields; unused on Desktop (catalog from daemon). */
  provider: string;
  modelId: string;
  baseUrl: string;
  presets: string[];
  /** Mode preselected for new sessions. */
  defaultMode: UiMode;
  /** Explicit `laji` / `lajid` path; empty = bundled sidecar → PATH → dev `target/release`. */
  daemonPath: string;
  /** Start the daemon when it is not reachable. */
  autoStartDaemon: boolean;
  theme: ThemePreference;
  locale: Locale;
  /** Chat timeline + composer interaction skin. */
  uiStyle: UiStyle;
  /** `ListRuns.limit` for the sidebar task list (1–200, clamped by the daemon as well). */
  historyLimit: number;
  /** The first-run wizard was completed (or skipped); false shows it on launch. */
  onboardingDone: boolean;
  /**
   * Usage telemetry switch. Off by default; the app never sends data anywhere —
   * on = extra diagnostic lines in `userData/logs/desktop.log`, nothing else.
   */
  telemetry: boolean;
  /** Keep a tray icon and hide the window to it on minimise / close instead of quitting. */
  minimizeToTray: boolean;
  /** Ghost-text tab completion in the Monaco file panel (daemon `Complete` RPC). */
  tabCompletion: boolean;
  /** Daemon 同步的 profile 名；在此列表中的条目在设置页显示为已停用。 */
  disabledDaemonProfiles: string[];
}

export const HISTORY_LIMIT_MIN = 1;
export const HISTORY_LIMIT_MAX = 200;

export const DEFAULT_SETTINGS: DesktopSettings = {
  models: [],
  provider: "",
  modelId: "",
  baseUrl: "",
  presets: [],
  defaultMode: "auto",
  daemonPath: "",
  autoStartDaemon: true,
  theme: "system",
  locale: "zh-CN",
  uiStyle: "laji",
  historyLimit: 100,
  onboardingDone: false,
  telemetry: false,
  minimizeToTray: false,
  tabCompletion: true,
  disabledDaemonProfiles: [],
};

const UI_MODES: readonly UiMode[] = ["ask", "auto", "readonly", "plan"];
const THEMES: readonly ThemePreference[] = ["system", "light", "dark"];
const LOCALES: readonly Locale[] = ["zh-CN", "en"];

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

function parseUserModels(raw: unknown): UserModelEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: UserModelEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const rawId = str(o.id, "").trim();
    const presetId = str(o.presetId, "").trim();
    const modelId = str(o.modelId, "").trim();
    if (rawId === "" || presetId === "" || modelId === "") continue;
    out.push({
      id: profileIdFromId(rawId, presetId, modelId),
      presetId: presetId as UserModelEntry["presetId"],
      modelId,
      baseUrl: str(o.baseUrl, "").trim(),
      enabled: typeof o.enabled === "boolean" ? o.enabled : true,
    });
  }
  return out.length > 0 ? out : null;
}

/** Coerce arbitrary JSON into a valid settings object; unknown or malformed fields fall back to defaults. */
export function normalizeSettings(raw: unknown): DesktopSettings {
  if (raw === null || typeof raw !== "object") return { ...DEFAULT_SETTINGS };
  const o = raw as Record<string, unknown>;
  const mode = o.defaultMode;
  const theme = o.theme;
  const locale = o.locale;
  const limit = typeof o.historyLimit === "number" && Number.isFinite(o.historyLimit) ? Math.round(o.historyLimit) : DEFAULT_SETTINGS.historyLimit;
  const models = parseUserModels(o.models) ?? [];
  return {
    models,
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [],
    defaultMode: UI_MODES.includes(mode as UiMode) ? (mode as UiMode) : DEFAULT_SETTINGS.defaultMode,
    daemonPath: str(o.daemonPath, DEFAULT_SETTINGS.daemonPath).trim(),
    autoStartDaemon: typeof o.autoStartDaemon === "boolean" ? o.autoStartDaemon : DEFAULT_SETTINGS.autoStartDaemon,
    theme: THEMES.includes(theme as ThemePreference) ? (theme as ThemePreference) : DEFAULT_SETTINGS.theme,
    locale: LOCALES.includes(locale as Locale) ? (locale as Locale) : DEFAULT_SETTINGS.locale,
    uiStyle: DEFAULT_SETTINGS.uiStyle,
    historyLimit: Math.min(HISTORY_LIMIT_MAX, Math.max(HISTORY_LIMIT_MIN, limit)),
    onboardingDone: bool(o.onboardingDone, DEFAULT_SETTINGS.onboardingDone),
    telemetry: bool(o.telemetry, DEFAULT_SETTINGS.telemetry),
    minimizeToTray: bool(o.minimizeToTray, DEFAULT_SETTINGS.minimizeToTray),
    tabCompletion: bool(o.tabCompletion, DEFAULT_SETTINGS.tabCompletion),
    disabledDaemonProfiles: parseDisabledDaemonProfiles(o.disabledDaemonProfiles),
  };
}

function parseDisabledDaemonProfiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (name !== "") out.push(name);
  }
  return out;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/** No-op: Desktop no longer writes model fields from the client. */
export function syncLegacyModelFields(_models: readonly UserModelEntry[]): Pick<DesktopSettings, "provider" | "modelId" | "baseUrl" | "presets"> {
  return { provider: "", modelId: "", baseUrl: "", presets: [] };
}

export function toModelSettings(s: DesktopSettings): ModelSettings {
  return {
    provider: "",
    modelId: "",
    baseUrl: "",
    presets: [],
    userModels: s.models.map((m) => ({
      id: m.id,
      presetId: m.presetId,
      modelId: m.modelId,
      baseUrl: m.baseUrl,
      enabled: m.enabled,
      label: displayLabelForEntry(m),
    })),
    disabledDaemonProfiles: s.disabledDaemonProfiles,
  };
}

/** Effective theme given the preference and the OS colour scheme. */
export function resolveTheme(pref: ThemePreference, systemDark: boolean): "light" | "dark" {
  if (pref === "system") return systemDark ? "dark" : "light";
  return pref;
}
