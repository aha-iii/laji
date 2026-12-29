// Dev mirror: Electron app sources live under `%LOCALAPPDATA%\laji-dev`, but the
// engine data dir must match packaged installs (`%LOCALAPPDATA%\laji`) so Desktop
// and Start Menu builds share one endpoint / one engine. When launched without
// inherited env (e.g. reopened from taskbar), default to that shared root.
//
// Override with explicit `LAJI_DATA_DIR` / `LAJI_CONFIG_DIR` when isolation is needed.

import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { lajiRoot } from "./laji-paths";

const DEV_MIRROR_DIR = "laji-dev";

/** Infer `%LOCALAPPDATA%\laji-dev` from `…/laji-dev/apps/laji-agent` (code mirror only). */
export function inferDevMirrorRoot(appRoot: string): string | null {
  const paths = /^[A-Za-z]:[\\/]/.test(appRoot) ? path.win32 : path;
  const resolved = paths.resolve(appRoot);
  const parts = resolved.split(paths.sep);
  const idx = parts.findIndex((p) => p.toLowerCase() === DEV_MIRROR_DIR);
  if (idx < 0) return null;
  return parts.slice(0, idx + 1).join(paths.sep);
}

/**
 * Set `LAJI_{DATA,CONFIG}_DIR` when missing in dev builds.
 * Uses the canonical shared root (`lajiRoot`), not the laji-dev code mirror.
 */
export function ensureDevAgentDataDir(_appRoot: string, packaged: boolean, log: Logger, platform: NodeJS.Platform = process.platform): void {
  if (packaged) return;
  const data = process.env.LAJI_DATA_DIR?.trim();
  const config = process.env.LAJI_CONFIG_DIR?.trim();
  if (data && config) return;

  // Prefer shared engine state with packaged LajiAgent (one endpoint file).
  // `NERVE_DEV_ROOT` / mirror path remain for source sync, not for daemon data.
  const shared = lajiRoot(process.env, platform);
  if (!data) process.env.LAJI_DATA_DIR = shared;
  if (!config) process.env.LAJI_CONFIG_DIR = shared;
  log.info(`dev agent data dir (shared with packaged): ${process.env.LAJI_DATA_DIR}`);
}
