// Apply Agent → Laji Code user models (`{dataRoot}/desktop-user-models.json`).
//
// `mergeModelOptions(settings.model, catalog)` drives the composer picker on both hosts, and
// the `userModels` / `disabledDaemonProfiles` halves of that input live in the Agent's
// settings. Code's user data dir is not the Agent's, so it reads the published file and
// re-reads it on change — otherwise the picker keeps showing a model list the Agent has
// already moved on from (see `@laji/client-core/shared/desktop-user-models`).

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  desktopUserModelsKey,
  desktopUserModelsPath,
  readDesktopUserModels,
} from "@laji/client-core/shared/desktop-user-models";
import type * as vscode from "vscode";

/** Last applied payload; `fs.watchFile` polls, so it fires without a real change. */
let lastKey: string | null = null;

function applyUserModels(refreshSettings: () => void, log: Logger): void {
  let file;
  try {
    file = readDesktopUserModels();
  } catch (e) {
    log.warn(`desktop user models read failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const key = desktopUserModelsKey(file);
  if (key === lastKey) return;
  lastKey = key;
  // The picker is rebuilt from `SessionSettings`, so re-reading those is the whole update.
  refreshSettings();
}

export function installDesktopUserModelsSync(
  context: vscode.ExtensionContext,
  refreshSettings: () => void,
  log: Logger,
): void {
  const file = desktopUserModelsPath();
  try {
    // Polls, so it also picks up the file appearing after the Agent's first write.
    fs.watchFile(file, { interval: 500 }, () => applyUserModels(refreshSettings, log));
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`desktop user models watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}
