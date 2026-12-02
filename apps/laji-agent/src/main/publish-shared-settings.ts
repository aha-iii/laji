import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  patchSharedSettings,
  readSharedSettings,
  sharedSettingsDocumentKey,
  sharedSettingsPath,
  sharedSettingsValuesKey,
  type SharedSettingsDocument,
} from "@laji/client-core/shared/shared-settings";

import {
  applySharedSettingsToSettings,
  sharedSettingsFromSettings,
  type DesktopSettings,
} from "../shared/settings";

/** Publish the host-independent fields so laji-vscode can read and edit them back. */
export function publishSharedSettings(settings: DesktopSettings): SharedSettingsDocument {
  return patchSharedSettings(sharedSettingsFromSettings(settings), "desktop");
}

export interface SharedSettingsWatch {
  dispose(): void;
}

/**
 * Apply the edits Laji Code wrote (`updatedBy: "vscode"`).
 *
 * Polling, not `fs.watch`: the file only appears after Code's first save, which is the same
 * reason `ui-prefs-sync` and `tool-defaults` poll.
 *
 * Applying never publishes back — the user's next settings save carries the merged values.
 * That is what stops the two hosts from echoing each other.
 */
export function watchSharedSettings(
  current: () => DesktopSettings,
  apply: (next: DesktopSettings) => void,
  log: Logger,
  env: NodeJS.ProcessEnv = process.env,
): SharedSettingsWatch {
  const file = sharedSettingsPath(env);
  let lastKey: string | null = null;

  const run = (): void => {
    let doc: SharedSettingsDocument | null;
    try {
      doc = readSharedSettings(env);
    } catch (e) {
      log.warn(`shared settings read failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!doc || doc.updatedBy !== "vscode") return;
    const key = sharedSettingsDocumentKey(doc);
    if (key === lastKey) return;
    lastKey = key;

    const before = current();
    const next = applySharedSettingsToSettings(before, doc);
    // Code re-saves the whole settings object, so most fields land here unchanged; applying an
    // unchanged document would restart the daemon for nothing (see `settingsRequireRuntimeRestart`).
    if (
      sharedSettingsValuesKey(sharedSettingsFromSettings(next)) ===
      sharedSettingsValuesKey(sharedSettingsFromSettings(before))
    ) {
      return;
    }
    apply(next);
  };

  run();
  fs.watchFile(file, { interval: 500 }, run);
  return {
    dispose(): void {
      fs.unwatchFile(file, run);
    },
  };
}
