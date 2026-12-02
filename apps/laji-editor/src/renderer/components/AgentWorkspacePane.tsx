// Workspace-scoped Agent UI — shared by Editor Chat panel (same session host as main Agent).

import { resolveWebviewLocale, WebviewI18nProvider } from "@nerve-ext/webview/i18n";

import type { DesktopSettings } from "../../shared/settings";
import { post } from "../bridge";
import { AgentSessionProvider } from "../context/AgentSessionContext";
import { useAgentSessionContext } from "../context/AgentSessionContext";
import { useT } from "../i18n";
import { AgentSessionContent } from "./AgentSessionContent";
import { EditorSessionStrip } from "./EditorSessionStrip";
import { FilePicker } from "./FilePicker";

export interface AgentWorkspacePaneProps {
  workspacePath: string;
  workspaceName: string;
  settings: DesktopSettings;
  onOpenFile(path: string, line?: number): void;
  onOpenSettings(): void;
  onError(message: string): void;
}

export function AgentWorkspacePane(props: AgentWorkspacePaneProps) {
  return (
    <AgentSessionProvider workspacePath={props.workspacePath} onError={props.onError}>
      <AgentWorkspacePaneInner {...props} />
    </AgentSessionProvider>
  );
}

function AgentWorkspacePaneInner(props: AgentWorkspacePaneProps) {
  const t = useT();
  const session = useAgentSessionContext();

  if (!session.ready) {
    return (
      <div className="ed-chat-panel ed-chat-loading">
        <span className="spinner" aria-hidden="true" />
      </div>
    );
  }

  const toggleHistory = () => {
    if (!session.historyOpen) post({ type: "requestHistory" });
    session.setHistoryOpen(!session.historyOpen);
  };

  return (
    <WebviewI18nProvider locale={resolveWebviewLocale(props.settings.locale)}>
      <div className="ed-chat-panel">
        <div className="ed-chat-header">
          <span className="ed-chat-header-title">{t("panel.chat")}</span>
        </div>
        <EditorSessionStrip
          workspacePath={props.workspacePath}
          workspaceName={props.workspaceName}
          boundSkills={session.workspaceToolDefaults.skills}
          boundConnectors={session.workspaceToolDefaults.connectors}
          onWorkspaceToolDefaultsChange={(patch) => void session.onWorkspaceToolDefaultsChange(patch)}
          onManageSkills={props.onOpenSettings}
          onManageConnectors={props.onOpenSettings}
          runs={session.workspaceRuns}
          runsLoading={session.runs === null}
          runsError={session.runsError}
          activeRunId={session.sidebarActiveRunId}
          historyOpen={session.historyOpen}
          hasConversation={session.hasConversation}
          onNewTask={session.startNewTask}
          onOpenRun={session.openRun}
          onDismissRun={(run) => void session.dismissRun(run)}
          onRefresh={() => void session.refreshRuns()}
          onToggleHistory={toggleHistory}
          onShare={() => post({ type: "shareSession" })}
        />
        <div className="ed-chat-body">
          <div className="nd-column">
            <AgentSessionContent
              variant="panel"
              workspace={{ path: props.workspacePath, name: props.workspaceName, lastOpenedMs: Date.now() }}
              onOpenFile={props.onOpenFile}
              onOpenSettings={props.onOpenSettings}
              onManageSkills={props.onOpenSettings}
              onManageConnectors={props.onOpenSettings}
            />
          </div>
        </div>
        {session.filePickerOpen && (
          <FilePicker
            workspaceKey={props.workspacePath}
            onPick={session.applyPick}
            onClose={() => session.setFilePickerOpen(false)}
          />
        )}
      </div>
    </WebviewI18nProvider>
  );
}
