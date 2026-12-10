// Follow `<config_dir>/laji-settings.json` written by Laji Agent (`docs/design/settings-sync.md`).
//
// The settings page already reads the document on `settings:get`; an *open* page also has to
// follow the desktop's writes, so this poller pushes the merged object into the webview.
// Only `updatedBy: "desktop"` documents are applied — our own saves echo back otherwise.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  readSharedSettings,
  sharedSettingsDocumentKey,
  sharedSettingsPath,
  type SharedSettingsDocument,
} from "@laji/client-core/shared/shared-settings";
import * as vscode from "vscode";

import { SettingsWebviewPanel } from "./panel/SettingsWebviewPanel";

/** Last applied document; `fs.watchFile` polls, so it fires without a real change. */
let lastKey: string | null = null;

function apply(log: Logger): void {
  let doc: SharedSettingsDocument | null;
  try {
    doc = readSharedSettings();
  } catch (e) {
    log.warn(`shared settings read failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!doc || doc.updatedBy !== "desktop") return;
  const key = sharedSettingsDocumentKey(doc);
  if (key === lastKey) return;
  lastKey = key;
  SettingsWebviewPanel.followDesktopSettings(doc);
}

export function installSharedSettingsSync(context: vscode.ExtensionContext, log: Logger): void {
  apply(log);

  const file = sharedSettingsPath();
  try {
    // Polls, so the file appearing after the Agent's first save still lands.
    fs.watchFile(file, { interval: 500 }, () => apply(log));
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`shared settings watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}
