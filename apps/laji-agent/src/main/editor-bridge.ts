// Open the standalone Laji Editor app via OS protocol handler (`laji-editor://`).
// The Agent main process routes in-app file opens through `IpcHub.openEditorWorkspace`
// (embedded Editor window or laji-vscode); this module is for external handoff only.

import { shell } from "electron";

import { buildEditorFileUrl, buildEditorFocusUrl, buildEditorOpenUrl } from "@laji/bridge-client/editor";

export async function openWorkspaceInEditor(workspace: string): Promise<void> {
  await shell.openExternal(buildEditorOpenUrl(workspace));
}

export async function focusEditor(workspace: string): Promise<void> {
  await shell.openExternal(buildEditorFocusUrl(workspace));
}

export async function openFileInEditor(workspace: string, relPath: string, line?: number): Promise<void> {
  await shell.openExternal(buildEditorFileUrl(workspace, relPath, line));
}
