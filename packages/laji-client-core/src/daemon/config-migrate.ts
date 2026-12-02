// Non-destructive config.toml migrations for upgrades (never overwrite user edits).

import * as fs from "node:fs";

import type { Logger } from "./lifecycle";

const CONFIG_VERSION_MARKER = "# laji-config-version =";

/** Ensure baseline sections exist after upgrades; returns true when the file changed. */
export function migrateDaemonConfig(configPath: string, log: Logger): boolean {
  if (!fs.existsSync(configPath)) return false;
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (e) {
    log.warn(`config migration skipped (unreadable ${configPath}): ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }

  let changed = false;
  let next = text;

  if (!/\[permissions\]/m.test(next)) {
    next = `${next.trimEnd()}\n\n[permissions]\nmode = "auto"\n`;
    changed = true;
    log.info(`config migration: added [permissions] to ${configPath}`);
  }

  if (!next.includes(CONFIG_VERSION_MARKER)) {
    next = `${CONFIG_VERSION_MARKER} 1\n${next}`;
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(configPath, next.endsWith("\n") ? next : `${next}\n`, "utf8");
  }
  return changed;
}
