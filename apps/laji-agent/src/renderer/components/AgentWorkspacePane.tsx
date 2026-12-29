// Workspace-scoped Agent UI — shared by Editor Chat panel (same session host as main Agent).

import { useCallback, useMemo } from "react";

import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { resolveWebviewLocale, WebviewI18nProvider } from "@nerve-ext/webview/i18n";

import { isSessionDraft } from "../../shared/session-view";
import type { DesktopSettings } from "../../shared/settings";
import { chatUiFromSettings, composerUiFromSettings } from "../../shared/settings";
import { invoke, post } from "../bridge";
import { floatToolsAvailable } from "../dev-mode";
import { useAgentSession, type AgentSessionBootstrap } from "../hooks/useAgentSession";
import { useT } from "../i18n";
import { ChatView } from "./ChatView";
import { EditorSessionStrip } from "./EditorSessionStrip";
import { FilePicker } from "./FilePicker";
import { ModelUnresolvedDialog } from "./ModelUnresolvedDialog";
import { HomeView } from "./HomeView";
import { UiStyleProvider } from "@nerve-ext/webview/ui-style";

const DESKTOP_UI_STYLE = "laji" as const;

export interface AgentWorkspacePaneProps {
  workspacePath: string;
  taskTitles?: Record<string, string>;
  workspaceName: string;
  settings: DesktopSettings;
  bootstrap: AgentSessionBootstrap;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  onOpenRunReview(runId: string, checkpointId: string, paths: string[], surface?: "panel" | "dialog"): void;
  onOpenSettings(): void;
  onError(message: string): void;
  onPatchSettings?(patch: Partial<DesktopSettings>): void;
}

export function AgentWorkspacePane(props: AgentWorkspacePaneProps) {
  const t = useT();
  const session = useAgentSession({
    workspacePath: props.workspacePath,
    taskTitles: props.taskTitles,
    bootstrap: props.bootstrap,
    onError: props.onError,
  });

  const workspace = useMemo(
    () => ({
      path: props.workspacePath,
      name: props.workspaceName,
      lastOpenedMs: Date.now(),
    }),
    [props.workspacePath, props.workspaceName],
  );

  const selectedSession = session.workspaceRuns.find(
    (r) => session.sessionView.sessionRootRunId !== null && r.runId === session.sessionView.sessionRootRunId,
  );

  const installExpert = useCallback((id: string) => {
    void invoke("experts:install", { id }).then(() => session.refreshComposerExperts()).catch((e) => props.onError(e instanceof Error ? e.message : String(e)));
  }, [session.refreshComposerExperts, props.onError]);

  const uploadExpert = useCallback(() => {
    void (async () => {
      try {
        const picked = await invoke("experts:pickUpload", {});
        if (!picked) return;
        await invoke("experts:upload", { sourcePath: picked });
        session.refreshComposerExperts();
      } catch (e) {
        props.onError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [session.refreshComposerExperts, props.onError]);

  if (!session.ready) {
    return (
      <div className="ed-chat-panel ed-chat-loading">
        <span className="spinner" aria-hidden="true" />
      </div>
    );
  }

  const body = session.showSessionLoading ? (
    <div className="session-loading" role="status">
      <span className="spinner" aria-hidden />
      <span>{t("session.loading")}</span>
    </div>
  ) : session.sessionLoadError ? (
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
  ) : session.inSession ? (
    <ChatView
      chat={session.chat}
      selectedSessionRootRunId={session.sessionView.sessionRootRunId}
      selectedSessionPrompt={session.sessionView.title ?? selectedSession?.prompt ?? null}
      historyOpen={session.historyOpen}
      pickedFile={session.pickedFile}
      picking={session.filePickerOpen}
      showFloatToolRail={floatToolsAvailable() && props.settings.showFloatToolRail}
      onHideFloatToolRail={() => props.onPatchSettings?.({ showFloatToolRail: false })}
      onHideRunStatusBar={() => props.onPatchSettings?.({ showRunStatusBar: false })}
      showTurnNav={props.settings.showTurnNav}
      planApproveAutoExecute={props.settings.planApproveAutoExecute}
      {...composerUiFromSettings(props.settings)}
      {...chatUiFromSettings(props.settings)}
      onSend={session.send}
      onModeChange={session.setMode}
      onToolSurfaceChange={session.setToolSurface}
      onSandboxScopeChange={session.setSandboxScope}
      memoryPolicy={session.chat.memoryPolicy}
      onMemoryPolicyChange={session.setMemoryPolicy}
      onModelChange={session.setModel}
      onPickFile={() => session.setFilePickerOpen(true)}
      onPasteAttach={session.onPasteAttach}
      onPasteAttachError={props.onError}
      onOpenAttachment={(path) => session.openAttachment(path, props.onOpenFile)}
      loadAttachmentPreview={session.loadAttachmentPreview}
      onNewSession={session.startNewTask}
      onOpenSettings={props.onOpenSettings}
      skills={session.composerSkills}
      connectors={session.composerConnectors}
      experts={session.composerExperts}
      marketExperts={session.composerMarketExperts}
      onManageSkills={props.onOpenSettings}
      onManageConnectors={props.onOpenSettings}
      onManageExperts={props.onOpenSettings}
      onInstallExpert={installExpert}
      onUploadExpert={uploadExpert}
      onOpenSkillDetail={props.onOpenSettings}
      onOpenConnectorDetail={props.onOpenSettings}
      onOpenExpertDetail={props.onOpenSettings}
      onApprove={session.approve}
      onDecidePlan={session.decidePlan}
      onDecideQuestions={session.decideQuestions}
      onDecideModeSwitch={session.decideModeSwitch}
      onOpenDiff={session.openDiff}
      onOpenFile={props.onOpenFile}
      onOpenRunReview={props.onOpenRunReview}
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
      onCloseHistory={() => session.setHistoryOpen(false)}
      onRefreshHistory={() => post({ type: "requestHistory" })}
      onReplay={(runId) => post({ type: "replayRun", runId })}
      onContinue={(runId) => {
        post({ type: "continueFrom", runId });
        session.setHistoryOpen(false);
      }}
      onForkRun={(runId, opts) => {
        post({ type: "forkRun", runId, worktree: opts?.worktree === true });
      }}
      onContinueWorking={(runId, followUpText, mediaPaths) => {
        post({ type: "resumeRun", runId, followUpText, mediaPaths });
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
  ) : (
    <HomeView
      workspace={workspace}
      ttySkin={props.settings.workbenchSkin === "terminal"}
      mode={session.chat.mode}
      sandboxScope={session.chat.sandboxScope}
      toolSurface={session.chat.toolSurface}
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
      onSandboxScopeChange={session.setSandboxScope}
      memoryPolicy={session.chat.memoryPolicy}
      onMemoryPolicyChange={session.setMemoryPolicy}
      onToolSurfaceChange={session.setToolSurface}
      onModelChange={session.setModel}
      onPickFile={() => session.setFilePickerOpen(true)}
      onPasteAttach={session.onPasteAttach}
      onPasteAttachError={props.onError}
      onOpenAttachment={(path) => session.openAttachment(path, props.onOpenFile)}
      loadAttachmentPreview={session.loadAttachmentPreview}
      onNewSession={session.startNewTask}
      onOpenSettings={props.onOpenSettings}
      onPickWorkspace={props.onOpenSettings}
      skills={session.composerSkills}
      connectors={session.composerConnectors}
      experts={session.composerExperts}
      marketExperts={session.composerMarketExperts}
      onManageSkills={props.onOpenSettings}
      onManageConnectors={props.onOpenSettings}
      onManageExperts={props.onOpenSettings}
      onInstallExpert={installExpert}
      onUploadExpert={uploadExpert}
      onOpenSkillDetail={props.onOpenSettings}
      onOpenConnectorDetail={props.onOpenSettings}
      onOpenExpertDetail={props.onOpenSettings}
      variant="panel"
    />
  );

  const toggleHistory = () => {
    if (!session.historyOpen) post({ type: "requestHistory" });
    session.setHistoryOpen(!session.historyOpen);
  };

  return (
    <WebviewI18nProvider locale={resolveWebviewLocale(props.settings.locale)}>
      <UiStyleProvider value={DESKTOP_UI_STYLE}>
      <div className="ed-chat-panel">
        <div className="ed-chat-header">
          <span className="ed-chat-header-title">{t("panel.chat")}</span>
        </div>
        <EditorSessionStrip
          workspaceName={props.workspaceName}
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
          <div className="nd-column">{body}</div>
        </div>
        {session.filePickerOpen && (
          <FilePicker
            key={props.workspacePath}
            onPick={session.applyPick}
            onClose={() => session.setFilePickerOpen(false)}
          />
        )}
        {session.sendGate.gate && (
          <ModelUnresolvedDialog
            onPick={(modelId) => {
              session.setModel(modelId);
              session.sendGate.decide({ kind: "model", modelId });
            }}
            onClose={() => session.sendGate.decide({ kind: "cancel" })}
          />
        )}
      </div>
      </UiStyleProvider>
    </WebviewI18nProvider>
  );
}
