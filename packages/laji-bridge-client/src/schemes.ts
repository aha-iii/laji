// Registered by each Electron app via `app.setAsDefaultProtocolClient` and
// electron-builder `protocols`. Agent and Editor use distinct schemes so either
// binary can be installed/uninstalled without stealing the other's handler.

/** Laji Agent (`apps/laji-agent`). */
export const AGENT_SCHEME = "laji-agent";

/** Laji Editor (`apps/laji-editor`). */
export const EDITOR_SCHEME = "laji-editor";

/** Legacy desktop scheme; kept for migration from `apps/desktop`. */
export const LEGACY_DESKTOP_SCHEME = "laji";
