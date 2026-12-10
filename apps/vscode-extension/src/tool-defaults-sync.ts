// Apply Agent → Laji Code tool picks (`{dataRoot}/desktop-tool-defaults.json`).
//
// The picks (skills / MCP / experts, workspace defaults + per task) are edited in the Agent
// window's 「+」 menu, and Code's user data dir is not the Agent's, so there is nothing to
// read from `getConfiguration()`. The Agent publishes the file on every session change;
// we read it on activate, when the file updates, and when a folder is opened.
// Protocol / schema: `@laji/client-core/shared/tool-defaults-bridge`.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import {
  desktopToolDefaultsPath,
  readToolDefaultsFile,
  toolDefaultsKey,
  type ToolDefaultsFile,
} from "@laji/client-core/shared/tool-defaults-bridge";
import * as vscode from "vscode";

import type { SessionController } from "./panel/SessionController";

/** Last applied payload; `fs.watchFile` polls, so it fires without a real change. */
let lastKey: string | null = null;

function applyToolDefaults(controller: SessionController, log: Logger): void {
  let doc: ToolDefaultsFile;
  try {
    doc = readToolDefaultsFile(desktopToolDefaultsPath());
  } catch (e) {
    log.warn(`desktop tool defaults read failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const key = toolDefaultsKey(doc);
  if (key === lastKey) return;
  lastKey = key;
  controller.applyBridgedToolDefaults();
}

export function installDesktopToolDefaultsSync(
  context: vscode.ExtensionContext,
  controller: SessionController,
  log: Logger,
): void {
  applyToolDefaults(controller, log);

  const file = desktopToolDefaultsPath();
  try {
    // Polls, so it also picks up the file appearing after the Agent's first write.
    fs.watchFile(file, { interval: 500 }, () => applyToolDefaults(controller, log));
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`desktop tool defaults watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      // The same payload now applies to a workspace we had no root for: re-apply it.
      lastKey = null;
      applyToolDefaults(controller, log);
    }),
  );
}
