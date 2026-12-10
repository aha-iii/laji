// Apply Agent → VS Code session handoff when the user opens the external editor.

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { sameWorkspace } from "@laji/client-core/shared/run-list";
import {
  desktopSessionSyncPath,
  isDesktopSessionSyncFresh,
  parseDesktopSessionSync,
  readDesktopSessionSync,
  sessionSyncFromEnv,
  type DesktopSessionSync,
} from "@laji/client-core/shared/desktop-session-sync";
import { desktopTaskTitlesPath } from "@laji/client-core/shared/desktop-task-titles";
import * as vscode from "vscode";

import type { ChatViewProvider } from "./panel/ChatViewProvider";
import type { SessionController } from "./panel/SessionController";
import { workspaceRoot } from "./panel/context";

let lastAppliedKey = "";

function syncKey(sync: DesktopSessionSync): string {
  return `${sync.workspaceRoot}:${sync.sessionRootRunId}:${sync.updatedAtMs}`;
}

async function applyDesktopSessionSync(
  sync: DesktopSessionSync,
  controller: SessionController,
  provider: ChatViewProvider,
  log: Logger,
): Promise<void> {
  const key = syncKey(sync);
  if (key === lastAppliedKey) return;
  const root = workspaceRoot();
  if (!root || !sameWorkspace(root, sync.workspaceRoot)) return;
  if (!isDesktopSessionSyncFresh(sync)) return;

  lastAppliedKey = key;
  log.info(`desktop session sync: replay ${sync.sessionRootRunId} for ${sync.workspaceRoot}`);
  await controller.replay(sync.sessionRootRunId);
  provider.reveal();
}

async function applyFromSources(
  controller: SessionController,
  provider: ChatViewProvider,
  log: Logger,
): Promise<void> {
  const sync = readDesktopSessionSync() ?? sessionSyncFromEnv();
  if (!sync) return;
  await applyDesktopSessionSync(sync, controller, provider, log);
}

export function installDesktopSessionSync(
  context: vscode.ExtensionContext,
  controller: SessionController,
  provider: ChatViewProvider,
  log: Logger,
): void {
  setTimeout(() => void applyFromSources(controller, provider, log), 0);

  const file = desktopSessionSyncPath();
  try {
    fs.watchFile(file, { interval: 500 }, () => {
      void applyFromSources(controller, provider, log);
    });
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file) });
  } catch (e) {
    log.warn(`desktop session watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  const titlesFile = desktopTaskTitlesPath();
  try {
    fs.watchFile(titlesFile, { interval: 500 }, () => {
      void controller.sendSidebarRuns();
    });
    context.subscriptions.push({ dispose: () => fs.unwatchFile(titlesFile) });
  } catch (e) {
    log.warn(`desktop task titles watch skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void applyFromSources(controller, provider, log);
    }),
  );

  const poll = setInterval(() => {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const sync = parseDesktopSessionSync(raw);
      if (sync && syncKey(sync) !== lastAppliedKey) {
        void applyDesktopSessionSync(sync, controller, provider, log);
      }
    } catch {
      // missing until Agent publishes on editor open
    }
  }, 1000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
}
