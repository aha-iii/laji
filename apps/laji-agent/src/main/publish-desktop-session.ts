import {
  writeDesktopSessionSync,
  type DesktopSessionSync,
} from "@laji/client-core/shared/desktop-session-sync";

/** Publish the Agent's focused session for laji-vscode to select on editor open. */
export function publishDesktopSessionSync(workspaceRoot: string, sessionRootRunId: string): DesktopSessionSync {
  return writeDesktopSessionSync({ workspaceRoot, sessionRootRunId });
}
