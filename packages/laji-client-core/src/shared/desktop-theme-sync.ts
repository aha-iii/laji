// Shared desktop ↔ laji-vscode theme bridge. Laji Agent writes
// `{dataRoot}/desktop-theme.json`; the VS Code extension reads it on activate,
// on workspace changes, and when the file updates.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { lajiRoot } from "./laji-assets";

export type DesktopThemePreference = "system" | "light" | "dark";
export type DesktopThemeEffective = "light" | "dark";

export interface DesktopThemeSync {
  preference: DesktopThemePreference;
  effective: DesktopThemeEffective;
  updatedAtMs: number;
}

/** Built-in VS Code themes closest to Laji Agent `theme.css`. */
export const VSCODE_DARK_COLOR_THEME = "Default Dark Modern";
export const VSCODE_LIGHT_COLOR_THEME = "Default Light Modern";

const PREFS: ReadonlySet<string> = new Set(["system", "light", "dark"]);
const EFFECTIVE: ReadonlySet<string> = new Set(["light", "dark"]);

/** Same root as laji-agent `lajiRoot()` / daemon data dir (defined once in `./laji-assets`). */
export function lajiDataRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return lajiRoot(env, platform, home);
}

export function desktopThemeSyncPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-theme.json");
}

export function parseDesktopThemeSync(raw: string): DesktopThemeSync | null {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const preference = o.preference;
    const effective = o.effective;
    const updatedAtMs = o.updatedAtMs;
    if (
      typeof preference !== "string" ||
      typeof effective !== "string" ||
      !PREFS.has(preference) ||
      !EFFECTIVE.has(effective)
    ) {
      return null;
    }
    return {
      preference: preference as DesktopThemePreference,
      effective: effective as DesktopThemeEffective,
      updatedAtMs: typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    };
  } catch {
    return null;
  }
}

export function readDesktopThemeSync(env: NodeJS.ProcessEnv = process.env): DesktopThemeSync | null {
  try {
    return parseDesktopThemeSync(fs.readFileSync(desktopThemeSyncPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export function writeDesktopThemeSync(
  sync: Pick<DesktopThemeSync, "preference" | "effective">,
  env: NodeJS.ProcessEnv = process.env,
): DesktopThemeSync {
  const file = desktopThemeSyncPath(env);
  const payload: DesktopThemeSync = {
    preference: sync.preference,
    effective: sync.effective,
    updatedAtMs: Date.now(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

export function desktopThemeSyncEnvVars(sync: DesktopThemeSync): Record<string, string> {
  return {
    NERVE_DESKTOP_THEME: sync.effective,
    NERVE_DESKTOP_THEME_PREF: sync.preference,
  };
}
