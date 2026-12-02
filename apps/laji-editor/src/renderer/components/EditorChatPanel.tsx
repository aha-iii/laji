// Editor window secondary sidebar — same Agent session UI as the main window.

import type { DesktopSettings } from "../../shared/settings";
import { AgentWorkspacePane } from "./AgentWorkspacePane";

interface Props {
  workspacePath: string | null;
  workspaceName: string | null;
  settings: DesktopSettings;
  onOpenFile(path: string): void;
  onError(message: string): void;
  onOpenAgent(): void;
}

export function EditorChatPanel(props: Props) {
  if (!props.workspacePath) return null;

  return (
    <AgentWorkspacePane
      workspacePath={props.workspacePath}
      workspaceName={props.workspaceName ?? props.workspacePath}
      settings={props.settings}
      onOpenFile={props.onOpenFile}
      onOpenSettings={props.onOpenAgent}
      onError={props.onError}
    />
  );
}
