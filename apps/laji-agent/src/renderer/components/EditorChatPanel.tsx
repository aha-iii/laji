// Editor window secondary sidebar — same Agent session UI as the main window.

import type { DesktopSettings } from "../../shared/settings";
import { composerUiFromSettings } from "../../shared/settings";
import { AgentWorkspacePane } from "./AgentWorkspacePane";

interface Props {
  workspacePath: string | null;
  taskTitles?: Record<string, string>;
  workspaceName: string | null;
  settings: DesktopSettings;
  onOpenFile(path: string, line?: number, endLine?: number): void;
  onError(message: string): void;
  onOpenAgent(): void;
  onPatchSettings(patch: Partial<DesktopSettings>): void;
}

export function EditorChatPanel(props: Props) {
  if (!props.workspacePath) return null;

  return (
    <AgentWorkspacePane
      workspacePath={props.workspacePath}
      taskTitles={props.taskTitles}
      workspaceName={props.workspaceName ?? props.workspacePath}
      settings={props.settings}
      bootstrap="sync"
      onOpenFile={props.onOpenFile}
      onOpenRunReview={(_runId, _checkpointId, paths) => {
        const p = paths[0];
        if (p) props.onOpenFile(p);
      }}
      onOpenSettings={props.onOpenAgent}
      onError={props.onError}
      onPatchSettings={props.onPatchSettings}
    />
  );
}
