// Conversation view. Every card (Markdown stream, tool cards, approval cards
// with coloured diff, FilesChanged, ContextCompacted, checkpoint notes) and the
// composer come from the VS Code extension's webview sources; the desktop only
// provides the scroll container and the history panel toggle.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, post } from "../bridge";
import { pushNotification } from "../notify";

import { ChatColumn } from "@nerve-ext/webview/components/ChatColumn";
import { ChatConversationScrollFab } from "@laji/ui/components/ChatConversationScrollFab";
import { ChatTurnNav } from "@nerve-ext/webview/components/ChatTurnNav";
import { ChatWorkspaceLayout } from "@laji/ui/components/ChatWorkspaceLayout";
import { CodeBlockContextMenu } from "@laji/ui/components/CodeBlockContextMenu";
import { CompactionArchiveModal } from "@nerve-ext/webview/components/CompactionArchiveModal";
import { Composer, type ComposerConnectorOption, type ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { ConnectionBar } from "@nerve-ext/webview/components/ConnectionBar";
import { Conversation } from "@laji/ui/components/Conversation";
import { pickContextDebugRun, runsInSessionChain } from "@nerve-ext/webview/run-context-debug";
import { useConversationScroll } from "@laji/ui/hooks/useConversationScroll";
import { hasPendingHistory } from "@laji/ui/history-arrival";
import { useDeferredRunLoader } from "@laji/ui/hooks/useDeferredRunLoader";
import { useShowConnectionBar } from "@laji/ui/hooks/useShowConnectionBar";
import { HistoryPanel } from "@nerve-ext/webview/components/HistoryPanel";
import { RunDetailModal } from "@nerve-ext/webview/components/RunDetailModal";
import { RunStatusBar } from "@nerve-ext/webview/components/RunStatusBar";
import { PluginBar } from "./PluginBar";
import type { ApprovalChoice, PlanChoice, SendOptions, ToolCancelMode } from "@laji/client-core/shared/messages";
import type { UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import {
  activeRun,
  activeSessionRuns,
  changedFilePathsForRuns,
  workingComposerRuns,
  normalizeConversationState,
  firstPendingPlan,
  pendingApprovals,
  pendingModeSwitches,
  restoreStateKey,
  visibleTimelineRuns,
} from "@laji/client-core/shared/reducer";
import { planApprovesWithExecution } from "@laji/client-core/shared/plan-merge";
import type { AppState as ChatState, PickedFile } from "@nerve-ext/webview/state";
import { resolveOverlayRun } from "@nerve-ext/webview/state";
import { useMultitaskUi } from "@nerve-ext/webview/useMultitaskUi";
import { useT } from "@nerve-ext/webview/i18n";
import { registerRunLocateHandler } from "@laji/ui/run-locate-bus";
import { publishActiveTurn } from "@laji/ui/active-turn-bus";

import { ErrorBoundary } from "./ErrorBoundary";
import { ContextMenu } from "./ContextMenu";
import type { SessionViewProps } from "@laji/ui/session-view-types";

/** Fence languages a browser renders itself (ext used for the temp snippet file). */
const CODE_BROWSER_LANGS = new Set(["html", "htm", "xhtml", "shtml", "svg", "xml", "mathml"]);

/** Minimum gap between two lazy-history requests while the pane sits at the top. */
const LAZY_HISTORY_REQUEST_MS = 400;

type Props = SessionViewProps;

/**
 * 把「函数字段」折成稳定引用，数据字段照常每帧更新。
 * 宿主每帧都会新建一批回调（App 侧的内联箭头），而 React 的 memo 是浅比较：
 * 只要一个与主时间线无关的帧传下去，整条时间线的元素树就会全部重建。
 * 这里用 latest-ref 把回调身份钉住。 */
function useStableFns<T extends object>(source: T): T {
  const latest = useRef(source);
  latest.current = source;
  const cache = useRef(new Map<PropertyKey, unknown>());
  const out: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(source)) {
    const value = (source as Record<PropertyKey, unknown>)[key];
    if (typeof value !== "function") {
      out[key] = value;
      continue;
    }
    let stable = cache.current.get(key);
    if (typeof stable !== "function") {
      stable = (...args: unknown[]) =>
        (latest.current as Record<PropertyKey, (...a: unknown[]) => unknown>)[key]?.(...args);
      cache.current.set(key, stable);
    }
    out[key] = stable;
  }
  return out as T;
}

/** shell 失败上报：右上角弹通知，正文带原始错误。 */
function reportShellFailure(action: string, error: unknown): void {
  pushNotification(`${action} 失败：${error instanceof Error ? error.message : String(error)}`);
}

export function ChatView(props: Props) {
  const { chat } = props;
  const t = useT();
  /** 右键运行状态条的落点：菜单只有「隐藏」一项，点了就等于关掉设置里那个开关。 */
  const [statusBarMenu, setStatusBarMenu] = useState<{ x: number; y: number } | null>(null);
  const lazyHistory = props.lazyHistoryRuns === true;
  const lazyRequestAtRef = useRef(0);
  /**
   * 懒加载历史：滚到顶且还有未拉取的历史轮，按节流间隔向后端要更早的轮次。 */
  const onReachTop = useCallback(() => {
    if (!lazyHistory) return;
    if (!hasPendingHistory(chat.conversation, chat.historyDeferredRunIds)) return;
    const now = Date.now();
    if (now - lazyRequestAtRef.current < LAZY_HISTORY_REQUEST_MS) return;
    lazyRequestAtRef.current = now;
    post({ type: "loadOlderTurns" });
  }, [lazyHistory, chat.conversation, chat.historyDeferredRunIds]);
  const { scrollRef, onScroll, pinToBottom, jumpToRun } = useConversationScroll(chat.conversation, chat.focusRunId, {
    sessionKey: props.selectedSessionRootRunId,
    deferredRunIds: chat.historyDeferredRunIds,
    onReachTop,
  });
  const [promptSeed, setPromptSeed] = useState<{ id: number; text: string; mediaPaths?: string[]; attachmentPaths?: string[] } | null>(null);

  // `current` feeds the RunStatusBar (which hides replay rows itself) and the composer's
  // run-active state. Use the session-scoped lookup for the composer half: a replayed /
  // mirrored history row that has not reached its terminal status yet must not flip the
  // composer into running while a finished conversation is still being backfilled.
  const current = activeRun(chat.conversation);
  const currentSession = activeSessionRuns(chat.conversation).at(-1) ?? null;
  const [focusedTurnRunId, setFocusedTurnRunId] = useState<string | null>(null);
  useEffect(() => {
    setFocusedTurnRunId(null);
  }, [props.selectedSessionRootRunId]);
  const onActiveTurnChange = useCallback((runId: string | null) => {
    setFocusedTurnRunId(runId);
  }, []);
  // 右栏的产物面板跟着这一轮走：读者滚到哪一轮，它列的就得是哪一轮的产物。
  useEffect(() => {
    publishActiveTurn(focusedTurnRunId);
  }, [focusedTurnRunId]);
  /** Rail click on a turn the host has not replayed yet (lazy history): fetch exactly that turn. */
  const onRequestRun = useCallback((runId: string) => {
    post({ type: "loadRun", runId });
  }, []);
  const allConversationRuns = useMemo(
    () => normalizeConversationState(chat.conversation).runs,
    [chat.conversation],
  );
  const sessionRuns = useMemo(() => {
    const root = props.selectedSessionRootRunId?.trim();
    return root ? runsInSessionChain(allConversationRuns, root) : allConversationRuns;
  }, [allConversationRuns, props.selectedSessionRootRunId]);
  const sessionRunOrder = useMemo(() => sessionRuns.map((r) => r.runId), [sessionRuns]);

  /**
   * 懒加载历史下，导航 rail 对宿主还没回放的轮次要能单点拉取（`loadRun`）；
   * 跳转动画等回放完成后由 `jumpToRun` 接手。 */
  useDeferredRunLoader({
    scrollRef,
    runOrder: sessionRunOrder,
    deferredRunIds: chat.historyDeferredRunIds,
    enabled: lazyHistory,
    onLoad: onRequestRun,
  });

  /**
   * Turns the rail lists: the visible timeline, scoped to the session on screen, so the rail and
   * the transcript agree on how many turns exist. The rail used to read the raw conversation
   * state, which during a switch still holds the session being left.
   */
  const turnNavRuns = useMemo(() => {
    const visible = visibleTimelineRuns(chat.conversation);
    const root = props.selectedSessionRootRunId?.trim();
    if (!root) return visible;
    const inSession = new Set(sessionRuns.map((r) => r.runId));
    return visible.filter((r) => inSession.has(r.runId));
  }, [chat.conversation, props.selectedSessionRootRunId, sessionRuns]);

  const jumpToLatestTurn = useCallback(() => {
    for (let i = turnNavRuns.length - 1; i >= 0; i--) {
      const id = turnNavRuns[i]!.runId;
      if (chat.historyDeferredRunIds.has(id)) onRequestRun(id);
      if (jumpToRun(id)) return;
    }
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
  }, [turnNavRuns, chat.historyDeferredRunIds, onRequestRun, jumpToRun, scrollRef]);

  /**
   * 产物面板点某一轮：落位后再闪一下。必须走 `jumpToRun`——它落位前先解除「贴底跟随」，
   * 否则下一批输出就把读者拽回底部。还没回放的轮次先向宿主单点要，等它进 DOM 再落位。
   */
  const locateRun = useCallback(
    (runId: string) => {
      const flash = () => {
        const el = scrollRef.current?.querySelector(`[data-run-id="${CSS.escape(runId)}"]`);
        if (!(el instanceof HTMLElement)) return;
        el.classList.add("nd-run-located");
        globalThis.setTimeout(() => el.classList.remove("nd-run-located"), 1700);
      };
      if (jumpToRun(runId)) {
        flash();
        return true;
      }
      if (!sessionRuns.some((run) => run.runId === runId)) return false;
      onRequestRun(runId);
      let tries = 0;
      const timer = globalThis.setInterval(() => {
        tries += 1;
        if (jumpToRun(runId)) {
          globalThis.clearInterval(timer);
          flash();
        } else if (tries >= 20) {
          globalThis.clearInterval(timer);
        }
      }, 100);
      return true;
    },
    [jumpToRun, onRequestRun, scrollRef, sessionRuns],
  );
  useEffect(() => registerRunLocateHandler(locateRun), [locateRun]);
  const contextDebugRun = useMemo(
    () => pickContextDebugRun(sessionRuns, focusedTurnRunId, props.selectedSessionRootRunId),
    [sessionRuns, focusedTurnRunId, props.selectedSessionRootRunId],
  );
  const inspectorRun = useMemo(() => {
    const targetId = focusedTurnRunId?.trim() || sessionRuns[0]?.runId;
    if (!targetId) return null;
    return sessionRuns.find((r) => r.runId === targetId) ?? sessionRuns[0] ?? null;
  }, [sessionRuns, focusedTurnRunId]);
  const contextPanelKey = `${props.selectedSessionRootRunId ?? ""}:${focusedTurnRunId ?? ""}`;
  const loadMemory = useCallback(async () => {
    const workspace = chat.config?.workspaceRoot?.trim();
    const excludeSessionRoot = props.selectedSessionRootRunId?.trim() || undefined;
    return invoke(
      "memory:show",
      workspace ? { workspace, excludeSessionRoot } : excludeSessionRoot ? { excludeSessionRoot } : {},
    );
  }, [chat.config?.workspaceRoot, props.selectedSessionRootRunId]);
  const onOpenMemoryFile = useCallback((filePath: string) => {
    void invoke("memory:open", { path: filePath }).catch(() => {
      /* shell.openPath errors surface via invoke rejection */
    });
  }, []);
  const onOpenInBrowser = useCallback((path: string) => {
    void invoke("files:openInBrowser", { path }).catch((e: unknown) =>
      reportShellFailure(t("files.context.openBrowser"), e),
    );
  }, [t]);
  const onCopyFilePath = useCallback((path: string) => {
    void invoke("files:resolvePath", { path }).then(
      (abs) => navigator.clipboard.writeText(abs),
      () => navigator.clipboard.writeText(path),
    );
  }, []);
  const onRevealInFolder = useCallback((path: string) => {
    void invoke("files:revealInFolder", { path }).catch((e: unknown) =>
      reportShellFailure(t("files.context.reveal"), e),
    );
  }, [t]);
  // Right-click on a chat code fence: save the snippet to a temp file and open
  // it with the default browser (html/svg/...) or the system default app.
  const [codeMenu, setCodeMenu] = useState<{ x: number; y: number; language: string; text: string } | null>(null);
  const onCodeContextMenu = useCallback(
    (e: { language: string; text: string; x: number; y: number }) => setCodeMenu(e),
    [],
  );
  const onCodeOpenInBrowser = useCallback((text: string, ext: string) => {
    void invoke("files:openSnippet", { text, ext, mode: "browser" }).catch((e: unknown) =>
      reportShellFailure(t("files.context.openBrowser"), e),
    );
  }, [t]);
  const onCodeOpenInSystem = useCallback((text: string, ext: string) => {
    void invoke("files:openSnippet", { text, ext, mode: "external" }).catch((e: unknown) =>
      reportShellFailure(t("files.context.open"), e),
    );
  }, [t]);
  const onCodeRevealSnippet = useCallback((text: string, ext: string) => {
    void invoke("files:openSnippet", { text, ext, mode: "reveal" }).catch((e: unknown) =>
      reportShellFailure(t("files.context.reveal"), e),
    );
  }, [t]);
  const loadModelInteractions = useCallback(
    async (sessionRootRunId: string, runId: string) =>
      invoke("inspector:modelInteractions", { sessionRootRunId, runId }),
    [],
  );
  const loadMemoryOps = useCallback(
    async (sessionRootRunId: string, runId: string) =>
      invoke("inspector:memoryOps", { sessionRootRunId, runId }),
    [],
  );
  // 正在跑的 composer 数（workingComposerRuns），供标题角标与轮导航用。
  // 注意：会话根过滤只在 current 半边做，这里全局统计。
  const workingCount = workingComposerRuns(chat.conversation).length;
  const workingSignatureRef = useRef("");
  useEffect(() => {
    if (workingCount <= 1) {
      workingSignatureRef.current = "";
      return;
    }
    const rows = workingComposerRuns(chat.conversation);
    const signature = rows.map((r) => `${r.runId}:${r.status}:${r.replay}`).join(",");
    if (workingSignatureRef.current === signature) return;
    workingSignatureRef.current = signature;
    post({
      type: "log",
      level: "warn",
      message: `[working-count] n=${workingCount} ${rows
        .map(
          (r) =>
            `${r.runId.slice(0, 8)}/st=${r.status}/replay=${r.replay}/items=${r.items.length}/lastSeq=${r.lastSeq}/parent=${r.parentRunId ? r.parentRunId.slice(0, 8) : "-"}`,
        )
        .join(" ")}`,
    });
  }, [chat.conversation, workingCount]);
  const toolPendingApprovals = useMemo(
    () => pendingApprovals(chat.conversation),
    [chat.conversation],
  );
  const reviewCount = toolPendingApprovals.length;
  const pendingPlanEntry = firstPendingPlan(chat.conversation);
  // 取第一个待决模式切换（pending/确认），按 callId 去重防重复提示。
  const pendingModeSwitch = pendingModeSwitches(chat.conversation)[0] ?? null;
  const composerPlanEntry = pendingPlanEntry;
  const conversationRuns = normalizeConversationState(chat.conversation).runs;
  // File-change rows whose file was created and deleted inside the same run would otherwise keep a
  // clickable ghost. Ask the host which of the reported paths still exist; `null` = unknown, keep all.
  const [livePaths, setLivePaths] = useState<ReadonlySet<string> | null>(null);
  const changedPathsKey = useMemo(() => changedFilePathsForRuns(conversationRuns).join("\n"), [conversationRuns]);
  /**
   * 审批卡片挂 `data-approval-call-id` 便于测试定位；一次只展示最早的待审批项，
   * 避免弹层堆叠。 */
  const restoreKey = useMemo(() => restoreStateKey(conversationRuns), [conversationRuns]);
  useEffect(() => {
    const paths = changedPathsKey === "" ? [] : changedPathsKey.split("\n");
    if (paths.length === 0) {
      setLivePaths(null);
      return;
    }
    let cancelled = false;
    void invoke("files:existingPaths", { paths }).then(
      (existing) => {
        // `null` = the host could not judge these paths (they sit outside the current workspace),
        // which must not read as "all files vanished".
        if (!cancelled) setLivePaths(existing === null ? null : new Set(existing));
      },
      () => {
        if (!cancelled) setLivePaths(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [changedPathsKey, restoreKey]);
  const pendingPlanRun = composerPlanEntry
    ? conversationRuns.find((r) => r.runId === composerPlanEntry.runId)
    : null;
  const planExecuteAfterApprove =
    props.planApproveAutoExecute === true ||
    (pendingPlanRun != null ? planApprovesWithExecution(pendingPlanRun, conversationRuns) : false);
  const multitask = useMultitaskUi(chat.conversation, chat.parallelQueue);
  const subagentRun = useMemo(() => resolveOverlayRun(chat.subagentDetail), [chat.subagentDetail]);
  const connected = chat.connection?.status === "connected";
  const reconnecting =
    chat.connection?.status === "connecting" || chat.connection?.status === "starting";
  const daemonBlocked = chat.connection?.status === "disconnected";
  const showConnectionBar = useShowConnectionBar(chat.connection);

  const stableFns = useStableFns(props);
  const onModeChange = useCallback(
    (mode: UiMode) => {
      props.onModeChange(mode);
    },
    [props],
  );
  /** 引用透传：Conversation 是 memo 的，props 必须保持稳定身份。 */
  const onOpenSettingsModel = useCallback(() => {
    props.onOpenSettings("model");
  }, [props]);
  /**
   * 回复入口挂 `data-approval-call-id` 供测试定位；一次只展示最早的待审批项，
   * 避免弹层堆叠。 */
  const send = useCallback(
    (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
      pinToBottom();
      props.onSend(text, mode, modelId, options);
    },
    [props, pinToBottom],
  );

  const conversationResetKey = useMemo(() => {
    const runs = normalizeConversationState(chat.conversation).runs;
    const last = runs[runs.length - 1];
    return `${props.selectedSessionRootRunId ?? ""}:${last?.runId ?? ""}:${last?.lastSeq ?? 0}`;
  }, [chat.conversation, props.selectedSessionRootRunId]);

  const onReusePrompt = useCallback(
    (payload: { text: string; mode?: string; modelId?: string; mediaPaths?: string[]; attachmentPaths?: string[]; action: "edit" | "retry" }) => {
      if (payload.action === "edit") {
        // 编辑重发走 promptSeed 重挂 Composer，保留附件与模式状态。
        setPromptSeed({ id: Date.now(), text: payload.text, mediaPaths: payload.mediaPaths, attachmentPaths: payload.attachmentPaths });
        return;
      }
      if (payload.mode) props.onModeChange(payload.mode as UiMode);
      if (payload.modelId) props.onModelChange(payload.modelId);
      pinToBottom();
      props.onSend(payload.text, (payload.mode as UiMode | undefined) ?? chat.mode, chat.modelId, {
        attachActiveFile: false,
        attachSelection: false,
        // 附件随 payload 原样带回，不丢媒体。
      });
    },
    [props, chat.mode, chat.modelId, pinToBottom],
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
        <ConnectionBar connection={chat.connection} onReconnect={props.onReconnect} />
      )}
      <ChatColumn
        contextDebugRun={contextDebugRun}
        inspectorRun={inspectorRun}
        sessionRuns={allConversationRuns}
        contextSessionKey={contextPanelKey}
        sessionRootRunId={props.selectedSessionRootRunId}
        showFloatToolRail={props.showFloatToolRail ?? true}
        onRequestHide={props.onHideFloatToolRail}
        loadMemory={loadMemory}
        onOpenMemoryFile={onOpenMemoryFile}
        loadModelInteractions={loadModelInteractions}
        loadMemoryOps={loadMemoryOps}
      >
      <ChatWorkspaceLayout
        scroll={
      <>
      <div className="nd-conversation-scroll" ref={scrollRef} onScroll={onScroll}>
        <ErrorBoundary
          resetKey={conversationResetKey}
          // 重试 = 重新拉子代理状态；spawn 失败页与重试共用一个入口，
          // 侧栏保持显示 daemon 状态。
          onRetry={() => post({ type: "resyncSubagents" })}
        >
          <div className="chat-rail-wrap">
          <Conversation
            {...stableFns}
            conversation={chat.conversation}
            sessionRootRunId={props.selectedSessionRootRunId}
            deferredRunIds={chat.historyDeferredRunIds}
            sessionRootPrompt={props.selectedSessionPrompt ?? null}
            workspaceName={chat.config?.workspaceName ?? ""}
            workspaceRoot={chat.config?.workspaceRoot}
            models={chat.config?.models ?? []}
            daemonBlocked={daemonBlocked}
            reconnecting={reconnecting}
            engineStarting={chat.connection?.status === "starting"}
            connectionDetail={chat.connection?.detail ?? null}
            parallelRuns={multitask.parallelRuns}
            mainRunId={multitask.mainRunId}
            onOpenParallelTask={multitask.openTaskDetail}
            onCancelRun={props.onCancel}
            onCancelTool={props.onCancelTool}
            onApprove={stableFns.onApprove}
            onDecidePlan={stableFns.onDecidePlan}
            onOpenPlan={props.onOpenPlan}
            onDecideQuestions={props.onDecideQuestions}
            onDecideModeSwitch={props.onDecideModeSwitch}
            onOpenDiff={stableFns.onOpenDiff}
            onOpenFile={stableFns.onOpenFile}
            onOpenInBrowser={onOpenInBrowser}
            onCopyFilePath={onCopyFilePath}
            onRevealInFolder={onRevealInFolder}
            onCodeContextMenu={onCodeContextMenu}
            onOpenRunReview={stableFns.onOpenRunReview}
            onOpenArtifactsPanel={props.onOpenArtifactsPanel}
            artifactsPanelRunId={props.artifactsPanelRunId}
            livePaths={livePaths}
            onOpenRun={stableFns.onOpenRun}
            onOpenSubagentRun={stableFns.onOpenSubagentRun}
            onRestoreCheckpoint={stableFns.onRestoreCheckpoint}
            onViewCompactionArchive={stableFns.onViewCompactionArchive}
            onRecoverConnection={props.onReconnect}
            onOpenSettings={onOpenSettingsModel}
            onReusePrompt={onReusePrompt}
            onForkRun={props.onForkRun}
            forkWorktreeAvailable={props.forkWorktreeAvailable}
            onContinueWorking={props.onContinueWorking}
            loadMedia={props.loadAttachmentPreview}
            conversationUsageSummary={props.conversationUsageSummary}
            renderMode={props.conversationRenderMode ?? "full"}
            scrollRoot={scrollRef}
            showMemoryRows={props.showMemoryRows ?? true}
            showCompactRows={props.showCompactRows ?? true}
            processDefaultCollapsed={props.processDefaultCollapsed ?? false}
            processKeepRecentTurns={props.processKeepRecentTurns ?? 1}
            /* 问题卡与审批卡互斥：同一 callId 已有审批卡时跳过问题卡，
               防止同一帧双弹层。 */
            dockQuestionsCallId={null}
            /* 未回放的轮次不弹问题卡，避免历史回填时弹层堆叠。 */
            dockModeSwitchCallId={pendingModeSwitch?.item.callId ?? null}
          />
          </div>
        </ErrorBoundary>
      </div>
      <ChatConversationScrollFab scrollRef={scrollRef} onJumpBottom={pinToBottom} />
      </>
        }
        turnNav={
          (props.showTurnNav ?? true) ? (
            <ChatTurnNav
              conversation={chat.conversation}
              runs={turnNavRuns}
              scrollRef={scrollRef}
              sessionRootRunId={props.selectedSessionRootRunId}
              sessionRootPrompt={props.selectedSessionPrompt ?? null}
              deferredRunIds={chat.historyDeferredRunIds}
              onActiveTurnChange={onActiveTurnChange}
              onRequestRun={onRequestRun}
              onJumpToRun={jumpToRun}
            />
          ) : null
        }
        composer={
      <>
      {props.showRunStatusBar ?? true ? (
        <RunStatusBar
          run={current}
          // 没接隐藏回调的宿主（如 Studio 舞台）就别弹菜单：点下去什么也不会发生。
          onContextMenu={
            props.onHideRunStatusBar
              ? (e) => {
                  e.preventDefault();
                  setStatusBarMenu({ x: e.clientX, y: e.clientY });
                }
              : undefined
          }
        />
      ) : null}
      {statusBarMenu ? (
        <ContextMenu
          x={statusBarMenu.x}
          y={statusBarMenu.y}
          items={[
            {
              id: "hide-run-status-bar",
              label: t("runStatusBar.menu.hide"),
              onClick: () => props.onHideRunStatusBar?.(),
            },
          ]}
          onClose={() => setStatusBarMenu(null)}
        />
      ) : null}
      <Composer
        mode={chat.mode}
        sandboxScope={chat.sandboxScope}
        toolSurface={chat.toolSurface}
        modelId={chat.modelId}
        models={chat.config?.models ?? []}
        editor={chat.editor}
        parentRunId={chat.parentRunId}
        disabled={chat.sending}
        connected={connected}
        picking={props.picking}
        pickedFile={props.pickedFile}
        activeRunId={currentSession?.runId ?? null}
        sessionId={props.selectedSessionRootRunId ?? chat.conversation.runs[0]?.runId ?? null}
        workspaceRoot={chat.config?.workspaceRoot}
        reviewCount={reviewCount}
        workingCount={workingCount}
        runningRuns={multitask.running}
        mainRunId={multitask.mainRunId}
        parallelQueue={multitask.parallelQueue}
        prefill={props.prefill ?? null}
        promptSeed={promptSeed}
        onSend={send}
        onModeChange={onModeChange}
        onSandboxScopeChange={props.onSandboxScopeChange}
        memoryPolicy={props.memoryPolicy}
        onMemoryPolicyChange={props.onMemoryPolicyChange}
        onToolSurfaceChange={props.onToolSurfaceChange}
        onModelChange={props.onModelChange}
        modelEfforts={props.modelEfforts}
        onModelEffortChange={props.onModelEffortChange}
        modelContexts={props.modelContexts}
        onModelContextChange={props.onModelContextChange}
        globalEffort={props.globalEffort}
        onGlobalEffortChange={props.onGlobalEffortChange}
        onPickFile={props.onPickFile}
        onPasteAttach={props.onPasteAttach}
        onPasteAttachError={props.onPasteAttachError}
        onOpenAttachment={props.onOpenAttachment}
        loadAttachmentPreview={props.loadAttachmentPreview}
        onCancelRun={props.onCancel}
        onNewSession={props.onNewSession}
        onOpenSettings={props.onOpenSettings}
        onOpenMemorySettings={props.onOpenMemorySettings}
        skills={props.skills}
        connectors={props.connectors}
        experts={props.experts}
        marketExperts={props.marketExperts}
        onManageSkills={props.onManageSkills}
        onUploadSkill={props.onUploadSkill}
        onManageConnectors={props.onManageConnectors}
        onInstallExpert={props.onInstallExpert}
        onUploadExpert={props.onUploadExpert}
        onManageExperts={props.onManageExperts}
        onOpenSkillDetail={props.onOpenSkillDetail}
        onOpenConnectorDetail={props.onOpenConnectorDetail}
        onOpenExpertDetail={props.onOpenExpertDetail}
        toolDefaultsKey={props.toolDefaultsKey}
        defaultSkills={props.defaultSkills}
        defaultConnectors={props.defaultConnectors}
        defaultExperts={props.defaultExperts}
        onToolDefaultsChange={props.onToolDefaultsChange}
        pendingQuestion={null /* 双卡去重：问题卡由 dock 侧承接，这里固定置空。 */}
        onDecideQuestions={props.onDecideQuestions}
        pendingPlan={null}
        planExecuteAfterApprove={planExecuteAfterApprove}
        onDecidePlan={props.onDecidePlan}
        onOpenPlan={props.onOpenPlan}
        composerEnterWithCtrl={props.composerEnterWithCtrl}
        composerBusyPolicy={props.composerBusyPolicy}
        parallelQueueMode={props.parallelQueueMode}
        composerQueuedSendPolicy={props.composerQueuedSendPolicy}
      />
      <PluginBar />
      </>
        }
      />
      </ChatColumn>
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
        onOpenPlan={props.onOpenPlan}
        onOpenDiff={props.onOpenDiff}
        onOpenFile={props.onOpenFile}
        onOpenInBrowser={onOpenInBrowser}
        onCopyFilePath={onCopyFilePath}
        onRevealInFolder={onRevealInFolder}
        onOpenRun={props.onOpenRun}
        onOpenSubagentRun={props.onOpenSubagentRun}
        onRestoreCheckpoint={props.onRestoreCheckpoint}
        onViewCompactionArchive={props.onViewCompactionArchive}
        onRecoverConnection={props.onReconnect}
        onOpenSettings={() => props.onOpenSettings("model")}
        onReusePrompt={onReusePrompt}
        onDecideQuestions={props.onDecideQuestions}
        onDecideModeSwitch={props.onDecideModeSwitch}
        onCancelTool={props.onCancelTool}
        onOpenRunReview={props.onOpenRunReview}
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
        onOpenPlan={props.onOpenPlan}
        onOpenDiff={props.onOpenDiff}
        onOpenFile={props.onOpenFile}
        onOpenInBrowser={onOpenInBrowser}
        onCopyFilePath={onCopyFilePath}
        onRevealInFolder={onRevealInFolder}
        onOpenRun={props.onOpenRun}
        onOpenSubagentRun={props.onOpenSubagentRun}
        onRestoreCheckpoint={props.onRestoreCheckpoint}
        onViewCompactionArchive={props.onViewCompactionArchive}
        onRecoverConnection={props.onReconnect}
        onOpenSettings={() => props.onOpenSettings("model")}
        onReusePrompt={onReusePrompt}
        onDecideQuestions={props.onDecideQuestions}
        onDecideModeSwitch={props.onDecideModeSwitch}
        onCancelTool={props.onCancelTool}
        onOpenRunReview={props.onOpenRunReview}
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
      {codeMenu ? (
        <CodeBlockContextMenu
          x={codeMenu.x}
          y={codeMenu.y}
          showBrowser={CODE_BROWSER_LANGS.has(codeMenu.language)}
          onOpenInBrowser={() => onCodeOpenInBrowser(codeMenu.text, codeMenu.language || "txt")}
          onOpenInSystem={() => onCodeOpenInSystem(codeMenu.text, codeMenu.language || "txt")}
          onCopyCode={() => void navigator.clipboard.writeText(codeMenu.text)}
          onRevealSnippet={() => onCodeRevealSnippet(codeMenu.text, codeMenu.language || "txt")}
          onClose={() => setCodeMenu(null)}
        />
      ) : null}
    </>
  );
}
