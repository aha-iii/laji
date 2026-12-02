// Conversation view. Every card (Markdown stream, tool cards, approval cards
// with coloured diff, FilesChanged, ContextCompacted, checkpoint notes) and the
// composer come from the VS Code extension's webview sources; the desktop only
// provides the scroll container and the history panel toggle.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ChatColumn } from "@nerve-ext/webview/components/ChatColumn";
import { ChatConversationScrollFab } from "@laji/ui/components/ChatConversationScrollFab";
import { useRunTailSpace } from "@laji/ui/hooks/useRunTailSpace";
import { CompactionArchiveModal } from "@nerve-ext/webview/components/CompactionArchiveModal";
import { Composer, type ComposerConnectorOption, type ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { ConnectionBar } from "@nerve-ext/webview/components/ConnectionBar";
import { Conversation } from "@nerve-ext/webview/components/Conversation";
import { pickContextDebugRun } from "@nerve-ext/webview/run-context-debug";
import { HistoryPanel } from "@nerve-ext/webview/components/HistoryPanel";
import { RunDetailModal } from "@nerve-ext/webview/components/RunDetailModal";
import { RunStatusBar } from "@nerve-ext/webview/components/RunStatusBar";
import type { ApprovalChoice, PlanChoice, SendOptions, ToolCancelMode } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";
import {
  activeRun,
  activeComposerSessionRuns,
  normalizeConversationState,
  firstPendingQuestion,
  pendingApprovals,
  pendingPlans,
} from "@laji/client-core/shared/reducer";
import type { AppState as ChatState, PickedFile } from "@nerve-ext/webview/state";
import { resolveOverlayRun } from "@nerve-ext/webview/state";
import { useMultitaskUi } from "@nerve-ext/webview/useMultitaskUi";
import { useT } from "@nerve-ext/webview/i18n";

/** Distance from the bottom (px) within which streaming output keeps auto-scrolling. */
const STICK_TO_BOTTOM_PX = 48;

interface Props {
  chat: ChatState;
  /** Sidebar highlight; stable queue key while the timeline is still loading. */
  selectedSessionRootRunId: string | null;
  /** First-turn prompt from the sidebar row when the root run is not yet on the timeline. */
  selectedSessionPrompt?: string | null;
  historyOpen: boolean;
  pickedFile: PickedFile | null;
  picking: boolean;
  onSend(text: string, mode: UiMode, modelId: string, options: SendOptions): void;
  onModeChange(mode: UiMode): void;
  onSandboxScopeChange(scope: import("@laji/client-core/shared/run-policy").UiSandboxScope): void;
  onModelChange(modelId: string): void;
  onPickFile(): void;
  onPasteAttach?: (files: File[]) => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
  onOpenAttachment?: (path: string) => void;
  loadAttachmentPreview?: (path: string) => Promise<string | null>;
  onNewSession(): void;
  onOpenSettings(target?: "model"): void;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  /** Plan card decision (`PlanProposed` → ApproveTool with the edited text). */
  onDecidePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onDecideQuestions?(runId: string, callId: string, choice: "answer" | "skip", answer: string): void;
  onDecideModeSwitch?(runId: string, callId: string, choice: "approve" | "reject"): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string): void;
  /** Load another run (plan continuation) via history replay. */
  onOpenRun(runId: string): void;
  /** Open a delegated child run in the sub-agent detail modal. */
  onOpenSubagentRun(runId: string): void;
  onCloseSubagentRun(): void;
  onRestoreCheckpoint(runId: string, checkpointId: string): void;
  onViewCompactionArchive(compactionId: string): void;
  onRestartDaemon(): void;
  onReconnect(): void;
  onCancel(runId: string): void;
  onCancelTool?(runId: string, callId: string, mode: ToolCancelMode): void;
  onCloseHistory(): void;
  onRefreshHistory(): void;
  onReplay(runId: string): void;
  onContinue(runId: string): void;
  onResumeBudget?(runId: string): void;
  onToggleCheckpoints(runId: string, open: boolean): void;
  onCompactionArchiveClosed(): void;
  skills?: ComposerSkillOption[];
  connectors?: ComposerConnectorOption[];
  onManageSkills?(): void;
  onUploadSkill?(): void;
  onManageConnectors?(): void;
}

export function ChatView(props: Props) {
  const { chat } = props;
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const runCountRef = useRef(normalizeConversationState(chat.conversation).runs.length);
  // 正在跑的那一轮自己补一屏的底部留白：「贴底」于是等于「这一轮的提问行在视口顶部」，
  // 新一轮开场时时间线往下流而不是接着上一轮连成一片（详见 useRunTailSpace）。
  useRunTailSpace(scrollRef, chat.conversation);
  const [promptSeed, setPromptSeed] = useState<{ id: number; text: string; mediaPaths?: string[] } | null>(null);

  useEffect(() => {
    const runs = normalizeConversationState(chat.conversation).runs;
    if (runs.length > runCountRef.current) {
      stickToBottom.current = true;
    }
    runCountRef.current = runs.length;
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [chat.conversation]);

  useEffect(() => {
    const runId = chat.focusRunId?.trim();
    if (!runId) return;
    const el = scrollRef.current?.querySelector(`[data-run-id="${runId}"]`);
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [chat.focusRunId, chat.conversation]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX;
  }, []);

  const pinToBottom = useCallback(() => {
    stickToBottom.current = true;
  }, []);

  const current = activeRun(chat.conversation);
  const contextDebugRun = useMemo(
    () =>
      pickContextDebugRun(
        normalizeConversationState(chat.conversation).runs,
        current?.runId ?? null,
        props.selectedSessionRootRunId,
      ),
    [chat.conversation, current?.runId, props.selectedSessionRootRunId],
  );
  const workingCount = activeComposerSessionRuns(chat.conversation).length;
  const reviewCount = pendingApprovals(chat.conversation).length + pendingPlans(chat.conversation).length;
  const pendingQuestion = firstPendingQuestion(chat.conversation);
  const multitask = useMultitaskUi(chat.conversation);
  const subagentRun = useMemo(() => resolveOverlayRun(chat.subagentDetail), [chat.subagentDetail]);
  const connected = chat.connection?.status === "connected";
  const reconnecting = chat.connection?.status === "connecting";
  const daemonBlocked = chat.connection?.status === "disconnected";
  const showConnectionBar = chat.connection?.status === "disconnected";

  const onModeChange = useCallback(
    (mode: UiMode) => {
      props.onModeChange(mode);
    },
    [props],
  );

  const send = useCallback(
    (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
      stickToBottom.current = true;
      props.onSend(text, mode, modelId, options);
    },
    [props],
  );

  const onReusePrompt = useCallback(
    (payload: { text: string; mode?: string; modelId?: string; mediaPaths?: string[]; action: "edit" | "retry" }) => {
      if (payload.action === "edit") {
        // 编辑只回填输入框，不动当前会话的模型 / 模式 —— 那是该历史轮次的记录，不是本轮选择。
        // 图片附件不走正文，必须一并回填，否则「编辑」会静默丢掉原图。
        setPromptSeed({ id: Date.now(), text: payload.text, mediaPaths: payload.mediaPaths });
        return;
      }
      if (payload.mode) props.onModeChange(payload.mode as UiMode);
      if (payload.modelId) props.onModelChange(payload.modelId);
      stickToBottom.current = true;
      props.onSend(payload.text, (payload.mode as UiMode | undefined) ?? chat.mode, chat.modelId, {
        attachActiveFile: false,
        attachSelection: false,
        // 重试必须带上原消息的图片附件，否则原图不进新一轮 run。
        mediaPaths: payload.mediaPaths,
      });
    },
    [props, chat.mode, chat.modelId],
  );

  return (
    <>
      {props.historyOpen && (
        <HistoryPanel
          runs={chat.history}
          currentParent={chat.parentRunId}
          checkpoints={chat.checkpoints}
          onClose={props.onCloseHistory}
          onRefresh={props.onRefreshHistory}
          onReplay={props.onReplay}
          onContinue={props.onContinue}
          onToggleCheckpoints={props.onToggleCheckpoints}
          onRestore={props.onRestoreCheckpoint}
        />
      )}
      {showConnectionBar && chat.connection && (
        <ConnectionBar connection={chat.connection} onReconnect={props.onReconnect} onRestart={props.onRestartDaemon} />
      )}
      <ChatColumn contextDebugRun={contextDebugRun} contextSessionKey={props.selectedSessionRootRunId}>
      <div className="chat-rail-stage">
      <div className="nd-conversation-scroll" ref={scrollRef} onScroll={onScroll}>
        <Conversation
          conversation={chat.conversation}
          sessionRootRunId={props.selectedSessionRootRunId}
          sessionRootPrompt={props.selectedSessionPrompt ?? null}
          workspaceName={chat.config?.workspaceName ?? ""}
          models={chat.config?.models ?? []}
          daemonBlocked={daemonBlocked}
          reconnecting={reconnecting}
          connectionDetail={chat.connection?.detail ?? null}
          parallelRuns={multitask.parallelRuns}
          mainRunId={multitask.mainRunId}
          onOpenParallelTask={multitask.openTaskDetail}
          onCancelRun={props.onCancel}
          onCancelTool={props.onCancelTool}
          onApprove={props.onApprove}
          onDecidePlan={props.onDecidePlan}
          onDecideQuestions={props.onDecideQuestions}
          onDecideModeSwitch={props.onDecideModeSwitch}
          onOpenDiff={props.onOpenDiff}
          onOpenFile={props.onOpenFile}
          onOpenRun={props.onOpenRun}
          onOpenSubagentRun={props.onOpenSubagentRun}
          onRestoreCheckpoint={props.onRestoreCheckpoint}
          onViewCompactionArchive={props.onViewCompactionArchive}
          onRestartDaemon={props.onRestartDaemon}
          onResumeBudget={props.onResumeBudget}
          onOpenSettings={() => props.onOpenSettings("model")}
          onReusePrompt={onReusePrompt}
          loadMedia={props.loadAttachmentPreview}
        />
      </div>
      <ChatConversationScrollFab scrollRef={scrollRef} onJumpBottom={pinToBottom} />
      </div>
      <RunDetailModal
        open={chat.subagentDetail.open}
        run={subagentRun}
        conversation={chat.subagentDetail.conversation}
        modalTitle={t("subagent.modal.title")}
        workspaceName={chat.config?.workspaceName ?? ""}
        daemonBlocked={daemonBlocked}
        reconnecting={reconnecting}
        connectionDetail={chat.connection?.detail ?? null}
        onApprove={props.onApprove}
        onDecidePlan={props.onDecidePlan}
        onOpenDiff={props.onOpenDiff}
        onOpenFile={props.onOpenFile}
        onOpenRun={props.onOpenRun}
        onOpenSubagentRun={props.onOpenSubagentRun}
        onRestoreCheckpoint={props.onRestoreCheckpoint}
        onViewCompactionArchive={props.onViewCompactionArchive}
        onRestartDaemon={props.onRestartDaemon}
        onOpenSettings={() => props.onOpenSettings("model")}
        onReusePrompt={onReusePrompt}
        onDecideQuestions={props.onDecideQuestions}
        onDecideModeSwitch={props.onDecideModeSwitch}
        onCancelTool={props.onCancelTool}
        onClose={props.onCloseSubagentRun}
        onCancelRun={props.onCancel}
        loadMedia={props.loadAttachmentPreview}
        loadError={chat.subagentDetail.error}
      />
      <RunDetailModal
        open={multitask.detailModalOpen}
        run={multitask.detailRun}
        conversation={chat.conversation}
        workspaceName={chat.config?.workspaceName ?? ""}
        daemonBlocked={daemonBlocked}
        reconnecting={reconnecting}
        connectionDetail={chat.connection?.detail ?? null}
        onApprove={props.onApprove}
        onDecidePlan={props.onDecidePlan}
        onOpenDiff={props.onOpenDiff}
        onOpenFile={props.onOpenFile}
        onOpenRun={props.onOpenRun}
        onOpenSubagentRun={props.onOpenSubagentRun}
        onRestoreCheckpoint={props.onRestoreCheckpoint}
        onViewCompactionArchive={props.onViewCompactionArchive}
        onRestartDaemon={props.onRestartDaemon}
        onOpenSettings={() => props.onOpenSettings("model")}
        onReusePrompt={onReusePrompt}
        onDecideQuestions={props.onDecideQuestions}
        onDecideModeSwitch={props.onDecideModeSwitch}
        onCancelTool={props.onCancelTool}
        onClose={multitask.closeTaskDetail}
        onCancelRun={props.onCancel}
        loadMedia={props.loadAttachmentPreview}
      />
      <CompactionArchiveModal
        open={chat.compactionArchive.open}
        loading={chat.compactionArchive.loading}
        error={chat.compactionArchive.error}
        archive={chat.compactionArchive.archive}
        onClose={() => props.onCompactionArchiveClosed()}
      />
      <RunStatusBar run={current} />
      <Composer
        mode={chat.mode}
        sandboxScope={chat.sandboxScope}
        toolSurface={chat.toolSurface}
        modelId={chat.modelId}
        models={chat.config?.models ?? []}
        editor={chat.editor}
        parentRunId={chat.parentRunId}
        disabled={chat.sending || !connected}
        activeRunId={current?.runId ?? null}
        sessionId={props.selectedSessionRootRunId ?? chat.conversation.runs[0]?.runId ?? null}
        reviewCount={reviewCount}
        workingCount={workingCount}
        runningRuns={multitask.running}
        mainRunId={multitask.mainRunId}
        onOpenTaskDetail={multitask.openTaskDetail}
        connected={connected}
        picking={props.picking}
        pickedFile={props.pickedFile}
        promptSeed={promptSeed}
        onSend={send}
        onModeChange={onModeChange}
        onSandboxScopeChange={props.onSandboxScopeChange}
        onModelChange={props.onModelChange}
        onPickFile={props.onPickFile}
        onPasteAttach={props.onPasteAttach}
        onPasteAttachError={props.onPasteAttachError}
        onOpenAttachment={props.onOpenAttachment}
        loadAttachmentPreview={props.loadAttachmentPreview}
        onCancelRun={props.onCancel}
        onNewSession={props.onNewSession}
        onOpenSettings={props.onOpenSettings}
        skills={props.skills}
        connectors={props.connectors}
        onManageSkills={props.onManageSkills}
        onUploadSkill={props.onUploadSkill}
        onManageConnectors={props.onManageConnectors}
        pendingQuestion={pendingQuestion}
        onDecideQuestions={props.onDecideQuestions}
      />
      </ChatColumn>
    </>
  );
}
