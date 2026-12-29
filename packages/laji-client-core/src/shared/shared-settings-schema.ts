// Pure half of `shared-settings.ts`: types, key whitelist, parsers, change keys.
//
// Deliberately free of `node:*` imports: the settings webview runs in a browser bundle
// (`platform: "browser"`) and imports the shared schema through the Agent's
// `shared/settings.ts`, so anything reaching `fs` here breaks the Code build.

export type SharedSettingsHost = "desktop" | "vscode";

export const SHARED_SETTINGS_VERSION = 1;

/** Composer controls a host may hide; mirrors the Agent `ComposerHiddenControls`. */
export interface SharedComposerHidden {
  memory: boolean;
  sandbox: boolean;
  mode: boolean;
}

/**
 * Every key is optional on purpose: a missing key means "this host keeps its own value",
 * which is how an older build stays compatible with a newer one.
 */
export interface SharedSettings {
  locale?: "zh-CN" | "en";
  telemetry?: boolean;
  computerUseMaxRounds?: number;
  computerUseTimeoutSecs?: number;
  computerUseCalibrate?: boolean;
  computerUsePlannerProfile?: string;
  computerUseDecideProfile?: string;
  computerUseGroundProfile?: string;
  computerUseEnabled?: boolean;
  computerUseAskPolicy?: "always_ask" | "per_app" | "allow_all";
  computerUseConfirmSensitive?: boolean;
  computerUseTakeoverOnInput?: boolean;
  computerUseShowGlow?: boolean;
  computerUseShowRipple?: boolean;
  computerUseShowControlBar?: boolean;
  maxWallSeconds?: number;
  maxToolCalls?: number;
  maxOutputTokens?: number;
  resumeRunsAfterReconnect?: boolean;
  toolResultInlineMaxBytes?: number;
  toolResultSpillPreviewBytes?: number;
  readPageMaxChars?: number;
  memoryInductionEnabled?: boolean;
  memoryInductionMinSessions?: number;
  memoryInductionIntervalHours?: number;
  monthlyBudgetEnabled?: boolean;
  monthlyBudgetUsd?: number;
  composerHidden?: SharedComposerHidden;
}

/** Serialisation order; also the "which keys may cross the bridge" whitelist. */
export const SHARED_SETTINGS_KEYS = [
  "locale",
  "telemetry",
  "computerUseMaxRounds",
  "computerUseTimeoutSecs",
  "computerUseCalibrate",
  "computerUsePlannerProfile",
  "computerUseDecideProfile",
  "computerUseGroundProfile",
  "computerUseEnabled",
  "computerUseAskPolicy",
  "computerUseConfirmSensitive",
  "computerUseTakeoverOnInput",
  "computerUseShowGlow",
  "computerUseShowRipple",
  "computerUseShowControlBar",
  "maxWallSeconds",
  "maxToolCalls",
  "maxOutputTokens",
  "resumeRunsAfterReconnect",
  "toolResultInlineMaxBytes",
  "toolResultSpillPreviewBytes",
  "readPageMaxChars",
  "memoryInductionEnabled",
  "memoryInductionMinSessions",
  "memoryInductionIntervalHours",
  "monthlyBudgetEnabled",
  "monthlyBudgetUsd",
  "composerHidden",
] as const satisfies readonly (keyof SharedSettings)[];

export interface SharedSettingsDocument {
  version: typeof SHARED_SETTINGS_VERSION;
  /** Monotonic per accepted write; `0` when the file was never written. */
  rev: number;
  /** Who wrote it last; the other host applies, the writer ignores its own echo. */
  updatedBy: SharedSettingsHost | "";
  values: SharedSettings;
}

const LOCALES: ReadonlySet<string> = new Set(["zh-CN", "en"]);
const HOSTS: ReadonlySet<string> = new Set(["desktop", "vscode"]);

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function int(value: unknown, min: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return undefined;
  return Math.round(value);
}

function composerHidden(value: unknown): SharedComposerHidden | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const memory = bool(o.memory);
  const sandbox = bool(o.sandbox);
  const mode = bool(o.mode);
  if (memory === undefined || sandbox === undefined || mode === undefined) return undefined;
  return { memory, sandbox, mode };
}

/** Unknown / mistyped keys are dropped rather than defaulted, so a bad field cannot flip a switch. */
export function parseSharedSettingsValues(raw: unknown): SharedSettings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  // Absent keys must stay absent: the merge in `patchSharedSettings` treats `undefined` as
  // "this host said nothing", and a materialised `undefined` would erase the other host's value.
  const out: Record<string, unknown> = {};
  const put = (key: keyof SharedSettings, value: unknown): void => {
    if (value !== undefined) out[key] = value;
  };
  put("locale", typeof o.locale === "string" && LOCALES.has(o.locale) ? o.locale : undefined);
  put("telemetry", bool(o.telemetry));
  put("computerUseMaxRounds", int(o.computerUseMaxRounds, 1));
  put("computerUseTimeoutSecs", int(o.computerUseTimeoutSecs, 60));
  put("computerUseCalibrate", bool(o.computerUseCalibrate));
  put(
    "computerUsePlannerProfile",
    typeof o.computerUsePlannerProfile === "string" ? o.computerUsePlannerProfile.trim().slice(0, 128) : undefined,
  );
  put(
    "computerUseDecideProfile",
    typeof o.computerUseDecideProfile === "string" ? o.computerUseDecideProfile.trim().slice(0, 128) : undefined,
  );
  put(
    "computerUseGroundProfile",
    typeof o.computerUseGroundProfile === "string" ? o.computerUseGroundProfile.trim().slice(0, 128) : undefined,
  );
  put("computerUseEnabled", bool(o.computerUseEnabled));
  put(
    "computerUseAskPolicy",
    o.computerUseAskPolicy === "always_ask" ||
      o.computerUseAskPolicy === "per_app" ||
      o.computerUseAskPolicy === "allow_all"
      ? o.computerUseAskPolicy
      : undefined,
  );
  put("computerUseConfirmSensitive", bool(o.computerUseConfirmSensitive));
  put("computerUseTakeoverOnInput", bool(o.computerUseTakeoverOnInput));
  put("computerUseShowGlow", bool(o.computerUseShowGlow));
  put("computerUseShowRipple", bool(o.computerUseShowRipple));
  put("computerUseShowControlBar", bool(o.computerUseShowControlBar));
  put("maxWallSeconds", int(o.maxWallSeconds, 1));
  put("maxToolCalls", int(o.maxToolCalls, 1));
  put("maxOutputTokens", int(o.maxOutputTokens, 1));
  put("resumeRunsAfterReconnect", bool(o.resumeRunsAfterReconnect));
  put("toolResultInlineMaxBytes", int(o.toolResultInlineMaxBytes, 1));
  put("toolResultSpillPreviewBytes", int(o.toolResultSpillPreviewBytes, 0));
  put("readPageMaxChars", int(o.readPageMaxChars, 0));
  put("memoryInductionEnabled", bool(o.memoryInductionEnabled));
  put("memoryInductionMinSessions", int(o.memoryInductionMinSessions, 1));
  put("memoryInductionIntervalHours", int(o.memoryInductionIntervalHours, 1));
  put("monthlyBudgetEnabled", bool(o.monthlyBudgetEnabled));
  put("monthlyBudgetUsd", int(o.monthlyBudgetUsd, 0));
  put("composerHidden", composerHidden(o.composerHidden));
  return out as SharedSettings;
}

/** `null` when the document is unreadable, not just empty — callers treat both as "no sync". */
export function parseSharedSettings(raw: string): SharedSettingsDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (o.version !== SHARED_SETTINGS_VERSION) return null;
  const rev = int(o.rev, 0) ?? 0;
  const updatedBy = typeof o.updatedBy === "string" && HOSTS.has(o.updatedBy) ? (o.updatedBy as SharedSettingsHost) : "";
  return { version: SHARED_SETTINGS_VERSION, rev, updatedBy, values: parseSharedSettingsValues(o.values) };
}

/** Stable string for change detection and for "did the merge actually change anything". */
export function sharedSettingsValuesKey(values: SharedSettings): string {
  return JSON.stringify(SHARED_SETTINGS_KEYS.map((key) => values[key] ?? null));
}

export function sharedSettingsDocumentKey(doc: SharedSettingsDocument): string {
  return `${doc.rev}:${doc.updatedBy}:${sharedSettingsValuesKey(doc.values)}`;
}
