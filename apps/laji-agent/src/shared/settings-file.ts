// `User/settings.json` — preferences (`DesktopSettings`) + nested `session` (former state.json).

import { DEFAULT_SETTINGS, normalizeSettings, type DesktopSettings } from "./settings";
import {
  DEFAULT_APP_STATE,
  normalizeAppPersistedState,
  type AppPersistedState,
  legacySettingsFromStateRaw,
  parseAppPersistedState,
} from "./state";

/** Document version: 1 = preferences only; 2 = preferences + `session`. */
export const SETTINGS_FILE_VERSION = 2;

export const SETTINGS_SESSION_KEY = "session";

export interface UserSettingsDocument {
  settings: DesktopSettings;
  session: AppPersistedState;
}

export function parseUserSettingsDocument(text: string | null): UserSettingsDocument {
  if (text === null || text.trim() === "") {
    return { settings: { ...DEFAULT_SETTINGS }, session: { ...DEFAULT_APP_STATE } };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, session: { ...DEFAULT_APP_STATE } };
  }
  if (raw === null || typeof raw !== "object") {
    return { settings: { ...DEFAULT_SETTINGS }, session: { ...DEFAULT_APP_STATE } };
  }
  const o = raw as Record<string, unknown>;
  const sessionRaw = o[SETTINGS_SESSION_KEY];
  const { version: _v, [SETTINGS_SESSION_KEY]: _s, ...prefs } = o;
  const settings = normalizeSettings(Object.keys(prefs).length > 0 ? prefs : o);
  const session =
    sessionRaw !== undefined && sessionRaw !== null && typeof sessionRaw === "object"
      ? normalizeAppPersistedState({ version: DEFAULT_APP_STATE.version, ...(sessionRaw as Record<string, unknown>) })
      : { ...DEFAULT_APP_STATE };
  return { settings, session };
}

/** @deprecated Use `parseUserSettingsDocument`. */
export function parseSettingsFile(text: string | null): DesktopSettings {
  return parseUserSettingsDocument(text).settings;
}

export function serializeUserSettingsDocument(doc: UserSettingsDocument): string {
  const settings = normalizeSettings(doc.settings);
  const session = normalizeAppPersistedState(doc.session);
  const { version: _sv, ...sessionBody } = session;
  return JSON.stringify(
    {
      version: SETTINGS_FILE_VERSION,
      ...settings,
      [SETTINGS_SESSION_KEY]: sessionBody,
    },
    null,
    2,
  );
}

/** @deprecated Use `serializeUserSettingsDocument`. */
export function serializeSettingsFile(settings: DesktopSettings): string {
  return serializeUserSettingsDocument({ settings, session: { ...DEFAULT_APP_STATE } });
}

/** One-shot import from legacy `state.json` (embedded or split settings + app fields). */
export function userSettingsDocumentFromLegacyStateJson(text: string | null): UserSettingsDocument {
  if (text === null || text.trim() === "") {
    return { settings: { ...DEFAULT_SETTINGS }, session: { ...DEFAULT_APP_STATE } };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, session: { ...DEFAULT_APP_STATE } };
  }
  const legacySettings = legacySettingsFromStateRaw(raw);
  const session = parseAppPersistedState(text);
  return {
    settings: legacySettings ?? { ...DEFAULT_SETTINGS },
    session,
  };
}
