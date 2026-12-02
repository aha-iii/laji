// Shared Home / Chat / loading / error body for Agent main window and Editor Chat panel.

import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";

import type { RecentWorkspace } from "../../shared/desktop-messages";
import { sameWorkspace } from "../../shared/run-list";
import { isSessionDraft } from "../../shared/session-view";
import { post } from "../bridge";
import { useAgentSessionContext } from "../context/AgentSessionContext";
import { useT } from "../i18n";
import { ChatView } from "./ChatView";
import { HomeView } from "./HomeView";

export interface AgentSessionContentProps {
  variant: "main" | "panel";
  workspace: RecentWorkspace | null;
  onOpenFile(path: string, line?: number, endLine?: number): void;
  onOpenSettings(target?: "model"): void;
  onPickWorkspace?(): void;
  onPasteAttachError?(detail: string): void;
  onUploadSkill?(): void;
  onManageSkills(): void;
  onManageConnectors(): void;
}

export function AgentSessionContent(props: AgentSessionContentProps) {
  const t = useT();
  const session = useAgentSessionContext();

  const selectedSession = session.sessionRuns.find(
    (r) =>
      session.sessionView.sessionRootRunId !== null &&
      r.runId === session.sessionView.sessionRootRunId &&
      props.workspace !== null &&
      sameWorkspace(r.workspaceRoot, props.workspace.path),
  );

  if (session.showSessionLoading) {
    return (
      <div className="session-loading" role="status">
        <span className="spinner" aria-hidden />
        <span>{t("session.loading")}</span>
      </div>
    );
  }

  if (session.sessionLoadError) {
    return (
      <div className="session-empty-recovery">
        <h2>{t("session.empty.title")}</h2>
        <p className="muted">{session.sessionView.error ?? t("session.empty.body")}</p>
        <div className="session-empty-actions">
          <button
            type="button"
            className="ant-btn ant-btn-primary"
            onClick={() => {
              const runId = session.sessionView.sessionRootRunId;
              if (runId) void session.reloadSelectedSession(runId);
            }}
          >
            {t("session.empty.retry")}
          </button>
          <button type="button" className="ant-btn" onClick={session.startNewTask}>
            {t("session.empty.newTask")}
          </button>
        </div>
      </div>
    );
  }

  if (session.inSession) {
    return (
      <ChatView
        chat={session.chat}
        selectedSessionRootRunId={session.sessionView.sessionRootRunId}
        selectedSessionPrompt={session.sessionView.title ?? selectedSession?.prompt ?? null}
        historyOpen={session.historyOpen}
        pickedFile={session.pickedFile}
        picking={session.filePickerOpen}
        onSend={session.send}
        onModeChange={session.setMode}
        onModelChange={session.setModel}
        onPickFile={() => session.setFilePickerOpen(true)}
        onPasteAttach={props.workspace ? session.onPasteAttach : undefined}
        onPasteAttachError={props.onPasteAttachError}
        onOpenAttachment={props.workspace ? (path) => session.openAttachment(path, props.onOpenFile) : undefined}
        loadAttachmentPreview={session.loadAttachmentPreview}
        onNewSession={session.startNewTask}
        onOpenSettings={props.onOpenSettings}
        skills={session.composerSkills}
        connectors={session.composerConnectors}
        onManageSkills={props.onManageSkills}
        onUploadSkill={props.onUploadSkill}
        onManageConnectors={props.onManageConnectors}
        toolDefaultsKey={session.toolDefaultsKey}
        defaultSkills={session.composerTools.skills}
        defaultConnectors={session.composerTools.connectors}
        onToolDefaultsChange={session.persistSessionToolDefaults}
        onApprove={session.approve}
        onDecidePlan={session.decidePlan}
        onDecideQuestions={session.decideQuestions}
        onDecideModeSwitch={session.decideModeSwitch}
        onOpenDiff={session.openDiff}
        onOpenFile={props.onOpenFile}
        onOpenRun={session.openRunById}
        onOpenSubagentRun={session.openSubagentRun}
        onCloseSubagentRun={session.closeSubagentRun}
        onRestoreCheckpoint={session.restoreCheckpoint}
        onViewCompactionArchive={(compactionId) => {
          session.dispatch({ type: "chat", action: { type: "compactionArchiveRequested", compactionId } });
          post({ type: "requestCompactionArchive", compactionId });
        }}
        onCompactionArchiveClosed={() => session.dispatch({ type: "chat", action: { type: "compactionArchiveClosed" } })}
        onRestartDaemon={() => post({ type: "restartDaemon" })}
        onReconnect={() => post({ type: "reconnect" })}
        onCancel={(runId) => post({ type: "cancelRun", runId })}
        onCancelTool={(runId, callId, mode) => post({ type: "cancelTool", runId, callId, mode })}
        onCloseHistory={() => session.setHistoryOpen(false)}
        onRefreshHistory={() => post({ type: "requestHistory" })}
        onReplay={(runId) => post({ type: "replayRun", runId })}
        onContinue={(runId) => {
          post({ type: "continueFrom", runId });
          session.setHistoryOpen(false);
        }}
        onToggleCheckpoints={(runId, open) => {
          if (open) {
            session.dispatch({ type: "chat", action: { type: "checkpointsRequested", runId } });
            post({ type: "requestCheckpoints", runId });
          } else {
            session.dispatch({ type: "chat", action: { type: "checkpointsCollapsed", runId } });
          }
        }}
      />
    );
  }

  return (
    <HomeView
      workspace={props.workspace}
      mode={session.chat.mode}
      modelId={session.chat.modelId}
      models={session.chat.config?.models ?? []}
      editor={isSessionDraft(session.sessionView) ? EMPTY_EDITOR_CONTEXT : session.chat.editor}
      parentRunId={session.chat.parentRunId}
      disabled={session.chat.sending}
      connected={session.chat.connection?.status === "connected"}
      picking={session.filePickerOpen}
      pickedFile={session.pickedFile}
      onSend={session.send}
      onModeChange={session.setMode}
      onModelChange={session.setModel}
      onPickFile={() => session.setFilePickerOpen(true)}
      onPasteAttach={props.workspace ? session.onPasteAttach : undefined}
      onPasteAttachError={props.onPasteAttachError}
      onOpenAttachment={props.workspace ? (path) => session.openAttachment(path, props.onOpenFile) : undefined}
      loadAttachmentPreview={session.loadAttachmentPreview}
      onNewSession={session.startNewTask}
      onOpenSettings={props.onOpenSettings}
      onPickWorkspace={props.onPickWorkspace ?? props.onOpenSettings}
      skills={session.composerSkills}
      connectors={session.composerConnectors}
      onManageSkills={props.onManageSkills}
      onUploadSkill={props.onUploadSkill}
      onManageConnectors={props.onManageConnectors}
      toolDefaultsKey={session.toolDefaultsKey}
      defaultSkills={session.composerTools.skills}
      defaultConnectors={session.composerTools.connectors}
      onToolDefaultsChange={session.persistSessionToolDefaults}
      variant={props.variant}
    />
  );
}
