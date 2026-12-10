// Apply Agent → Laji Code chat switches (`{dataRoot}/desktop-ui-prefs.json`).
//
// The switches live in the Agent window's settings, and Code's user data dir is not
// the Agent's, so `getConfiguration()` has nothing to read. The Agent publishes the
// file on every settings write; we read it on activate and re-read it on change so an
// open chat panel follows without a reload.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  desktopUiPrefsKey,
  desktopUiPrefsPath,
  readDesktopUiPrefs,
  type DesktopUiPrefs,
} from "@laji/client-core/shared/desktop-ui-prefs";
import * as vscode from "vscode";

import type { SessionController } from "./panel/SessionController";

/** Last applied payload; `fs.watchFile` polls, so it fires without a real change. */
let lastKey: string | null = null;

function applyUiPrefs(controller: SessionController, log: Logger): void {
  let prefs: DesktopUiPrefs;
  try {
    prefs = readDesktopUiPrefs();
  } catch (e) {
    log.warn(`desktop ui prefs read failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const key = desktopUiPrefsKey(prefs);
  if (key === lastKey) return;
  lastKey = key;
  controller.updateUiPrefs(prefs);
}

export function installDesktopUiPrefsSync(
  context: vscode.ExtensionContext,
  controller: SessionController,
  log: Logger,
): void {
  applyUiPrefs(controller, log);

  const file = desktopUiPrefsPath();
  try {
    // Polls, so it also picks up the file appearing after the Agent's first write.
    fs.watchFile(file, { interval: 500 }, () => applyUiPrefs(controller, log));
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`desktop ui prefs watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}
