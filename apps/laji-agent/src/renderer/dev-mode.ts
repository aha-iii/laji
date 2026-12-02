import type { AppInfo } from "../shared/desktop-messages";

/** Show Developer menu + dev shortcuts (Vite dev, laji-dev shell, unpackaged Electron). */
export function resolveRendererDevMode(info?: AppInfo | null): boolean {
  if (import.meta.env.DEV) return true;
  if (!info) return false;
  if (info.devShell) return true;
  if (!info.packaged) return true;
  return false;
}

/** Latest `app:info` seen by the renderer; `App.tsx` records it once it resolves. */
let latestAppInfo: AppInfo | null = null;

export function rememberAppInfo(info: AppInfo | null): void {
  latestAppInfo = info;
}

/**
 * The floating tool rail ships with the dev shell only: packaged installs are expected to have
 * no such affordance. Components that are not handed `devMode` gate on this instead.
 *
 * Unknown (no `app:info` yet) counts as available, so the laji-dev shell can never lose a
 * feature to a race with that IPC; `App.tsx` re-renders the tree as the info lands.
 */
export function floatToolsAvailable(): boolean {
  if (latestAppInfo === null) return true;
  return resolveRendererDevMode(latestAppInfo);
}
