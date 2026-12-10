import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { EMPTY_CONVERSATION, type ComposerConnectorOption, type ComposerExpertOption, type ComposerSkillOption } from "@laji/client-core/shared/model";
import { DRAFT_TOOL_DEFAULTS_KEY } from "@laji/client-core/shared/run-list";

import type { RunListEntry } from "@laji/client-core/shared/run-list";
import {
  isSidebarDraftRunId,
  makeDraftId,
  makeSidebarDraftEntry,
} from "@laji/client-core/shared/run-list";
import type { ApprovalChoice, PlanChoice, SendOptions, ToolCancelMode } from "../../src/shared/messages";
import type { UiMode, UiToolSurface } from "../../src/shared/model";
import type { UiMemoryPolicy } from "@laji/client-core/shared/run-policy";
import {
  activeRun,
  workingComposerRuns,
  firstPendingPlan,
  firstPendingQuestion,
  normalizeConversationState,
  pendingApprovals,
  pendingPlans,
} from "../../src/shared/reducer";
import { planApprovesWithExecution } from "@laji/client-core/shared/plan-merge";
import { ChatColumn } from "@laji/ui/components/ChatColumn";
import { ChatTurnNav } from "@laji/ui/components/ChatTurnNav";
import { ChatConversationScrollFab } from "@laji/ui/components/ChatConversationScrollFab";
import { ChatWorkspaceLayout } from "@laji/ui/components/ChatWorkspaceLayout";
import { CompactionArchiveModal } from "@laji/ui/components/CompactionArchiveModal";
import { Composer } from "@laji/ui/components/Composer";
import { ConnectionBar } from "@laji/ui/components/ConnectionBar";
import { useShowConnectionBar } from "@laji/ui/hooks/useShowConnectionBar";
import { usePreciseDragSelect } from "@laji/ui/hooks/usePreciseDragSelect";
import { useDeferredRunLoader } from "@laji/ui/hooks/useDeferredRunLoader";
import { useConversationScroll } from "@laji/ui/hooks/useConversationScroll";
import { hasPendingHistory } from "@laji/ui/history-arrival";
import { ProjectionWatermarks, planReplayRequests } from "@laji/ui/projection-reconcile";
import { Conversation } from "@laji/ui/components/Conversation";
import { pickContextDebugRun } from "@laji/ui/run-context-debug";
import { Header } from "@laji/ui/components/Header";
import { WorkspaceAddPopover } from "@laji/ui/components/WorkspaceAddPopover";
import { HistoryPanel } from "@laji/ui/components/HistoryPanel";
import { NewSessionHome } from "@laji/ui/components/NewSessionHome";
import { RunDetailModal } from "@laji/ui/components/RunDetailModal";
import { SessionStrip } from "@laji/ui/components/SessionStrip";
import { WebviewI18nProvider, resolveWebviewLocale, useT } from "@laji/ui/i18n";
import { MarkdownRendererProvider } from "@laji/ui/markdown-provider";
import { loadAttachmentPreview } from "@laji/ui/attachment-preview";
import { appReducer, initialState, resolveOverlayRun } from "@laji/ui/state";
import { useMultitaskUi } from "@laji/ui/useMultitaskUi";
import { useSidebarRuns } from "@laji/ui/useSidebarRuns";
import { DEFAULT_UI_STYLE, UiStyleProvider } from "@laji/ui/ui-style";
import { onHostMessage, post, readPersistedState, writePersistedState } from "./vscode";
import { loadModelInteractions } from "./model-interactions-load";
import { savePasteAttachments } from "./save-paste";

/**
 * 收到权威水位后等多久再比对。同一轮 IPC 里排在 `projectionCheck` 前面的事件可能还在队列里
 * 没落地，立刻比对会把「在途」误判成「丢失」，触发一次无谓的整段重放。
 */
const PROJECTION_RECONCILE_SETTLE_MS = 1_000;

/** 同一个 run 两次重放请求的最小间隔（对账每 15s 一轮，避免重复请求同一条流）。 */
const PROJECTION_REPLAY_COOLDOWN_MS = 30_000;

/**
 * 宿主的 `bootSession` 承诺最多按多久。恢复失败（没有链 / 引擎不可达）时不能把首页永久按住 ——
 * 到点放行，退回「空会话就是空会话」。
 */
const BOOT_SESSION_HOLD_MS = 6_000;

/** Minimum gap between two lazy-history requests while the pane sits at the top. */
const LAZY_HISTORY_REQUEST_MS = 400;

export function App() {
  usePreciseDragSelect();
  // 界面语言跟的是 Laji 设置里的 `locale`（不再跟 VS Code 的界面语言）。宿主写进 `<html lang>`
  // 的也是同一个值，所以首帧回退到它；设置页改语言时宿主再推一条 `locale` 消息过来。
  const [locale, setLocale] = useState(() => resolveWebviewLocale(document.documentElement.lang));
  useEffect(() => {
    document.documentElement.dataset.uiStyle = DEFAULT_UI_STYLE;
    return onHostMessage((msg) => {
      if (msg.type !== "locale") return;
      document.documentElement.lang = msg.locale;
      setLocale(resolveWebviewLocale(msg.locale));
    });
  }, []);
  return (
    <WebviewI18nProvider locale={locale}>
      <UiStyleProvider value={DEFAULT_UI_STYLE}>
      <MarkdownRendererProvider>
        <Panel />
      </MarkdownRendererProvider>
      </UiStyleProvider>
    </WebviewI18nProvider>
  );
}

function Panel() {
  const t = useT();
  const [state, dispatch] = useReducer(appReducer, initialState);
  /** Agent-window switches mirrored by the host (`config.uiPrefs`); a missing key keeps the component default. */
  const uiPrefs = state.config?.uiPrefs ?? {};
  const sessionRootRunId = useMemo(
    () => normalizeConversationState(state.conversation).runs[0]?.runId ?? null,
    [state.conversation],
  );
  // ---- 投影对账（见 @laji/ui/projection-reconcile，与 Agent 主窗口同源）----
  // 帧级水位：随帧**同步**推进，用于空洞判定。React state 的提交是异步的，连续到达的两个批次
  // 会读到同一个旧水位，把正常连号误判成空洞。
  const watermarksRef = useRef(new ProjectionWatermarks());
  /** 最新投影（render 期同步进 ref）：水位对账读它来回答「我有哪些 run、各自到了哪」。 */
  const conversationRef = useRef(state.conversation);
  conversationRef.current = state.conversation;
  /** 上一次为某个 run 请求重放的时刻，避免对账周期性地重复请求同一条流。 */
  const replayRequestedAtRef = useRef(new Map<string, number>());
  const reconcileTimerRef = useRef<number | null>(null);

  /** 请求宿主从 `fromSeq` 补齐差额（去抖：同一条流在冷却窗口内只请求一次）。 */
  const requestReplay = useCallback((runId: string, fromSeq: number) => {
    const now = Date.now();
    if (now - (replayRequestedAtRef.current.get(runId) ?? 0) < PROJECTION_REPLAY_COOLDOWN_MS) return;
    replayRequestedAtRef.current.set(runId, now);
    post({ type: "requestReplay", runId, fromSeq });
  }, []);
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);
  const [catalogSkills, setCatalogSkills] = useState<ComposerSkillOption[]>([]);
  const [catalogConnectors, setCatalogConnectors] = useState<ComposerConnectorOption[]>([]);
  const [catalogExperts, setCatalogExperts] = useState<ComposerExpertOption[]>([]);
  /** Why the catalog is empty/partial (daemon unreachable, unreadable skills dir…); null = all read. */
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [sessionKey, setSessionKey] = useState(DRAFT_TOOL_DEFAULTS_KEY);
  const [draftId, setDraftId] = useState<string | null>(() => makeDraftId());
  const [draftActive, setDraftActive] = useState(true);
  /**
   * 按住首页草稿页，直到确认「这个面板没有会话要显示」。
   *
   * 初值必须是 `true`：`ready` 之后宿主还要跑一段异步（刷新模型目录 / 连接器）才发 `init`，
   * 实测有 ~180ms 空窗（`laji-boot` 诊断里 t300 时 DOM 还带着 `nd-home`）。这段时间渲染端对会话
   * 一无所知，若按「空 = 新会话」直接渲染，就会先画一帧草稿首页再被 `init` 顶掉 —— 正是
   * 「先跳草稿页、后定位会话」那一闪。所以语义定为**未知即按住**：由 `init`（唯一权威答复）明确
   * 说没有会话要恢复时才放开，另有 6s 兜底防止宿主不回话时首页永久消失。
   */
  const [bootPending, setBootPending] = useState(true);
  /** User closed the draft tab; do not auto-resurrect until they click + again. */
  const [draftSuppressed, setDraftSuppressed] = useState(false);
  const [pendingRunId, setPendingRunId] = useState<string | null>(null);
  /** True until host snapshot clears the timeline after `newSession` (old runs still in state until then). */
  const [awaitingDraftSnapshot, setAwaitingDraftSnapshot] = useState(false);
  const [composerSkills, setComposerSkills] = useState<string[]>([]);
  const [composerConnectors, setComposerConnectors] = useState<string[]>([]);
  const [composerExperts, setComposerExperts] = useState<string[]>([]);
  /** Seeded text for the composer after 「编辑」 on a user message (`onReusePrompt`). */
  const [promptSeed, setPromptSeed] = useState<{ id: number; text: string; mediaPaths?: string[] } | null>(null);
  const [workspaceSkills, setWorkspaceSkills] = useState<string[]>([]);
  const [workspaceConnectors, setWorkspaceConnectors] = useState<string[]>([]);
  const [workspaceExperts, setWorkspaceExperts] = useState<string[]>([]);
  const [showFloatToolRail, setShowFloatToolRail] = useState(
    () => readPersistedState().showFloatToolRail ?? false,
  );

  const setFloatToolRailVisible = useCallback((visible: boolean) => {
    setShowFloatToolRail(visible);
    writePersistedState({ showFloatToolRail: visible });
  }, []);

  const toggleFloatToolRail = useCallback(() => {
    setShowFloatToolRail((prev) => {
      const next = !prev;
      writePersistedState({ showFloatToolRail: next });
      return next;
    });
  }, []);

  const requestSidebarRuns = useCallback(() => post({ type: "requestSidebarRuns" }), []);
  const sidebar = useSidebarRuns({
    workspaceRoot: state.config?.workspaceRoot,
    parentRunId: state.parentRunId,
    conversation: state.conversation,
    request: requestSidebarRuns,
  });

  useEffect(() => {
    const off = onHostMessage((msg) => {
      // ---- 投影对账：先按帧推进水位 / 判空洞，再交给 reducer ----
      // 顺序要紧：判出空洞的那一批必须**丢弃**（不进 reducer）。否则 `lastSeq` 会直接跳过缺口，
      // 水位从此看起来是同步的 —— 缺口就永久隐身了（「界面不动、后台在跑」正是这种形态）。
      if (msg.type === "init" || msg.type === "snapshot") {
        watermarksRef.current.seed(normalizeConversationState(msg.conversation).runs);
        // `init` 是「有没有会话要恢复」的权威答复：带 `bootSession` 就继续按住，否则立刻放开。
        // 注意不能只判 true —— 初值为 true，若不显式回落，无会话时会一直按住到超时。
        if (msg.type === "init") setBootPending(msg.bootSession === true);
      } else if (msg.type === "runEvent") {
        const gap = watermarksRef.current.observe(msg.runId, [msg.event.seq]);
        if (gap) {
          requestReplay(gap.runId, gap.fromSeq);
          return;
        }
      } else if (msg.type === "runEventBatch") {
        const gap = watermarksRef.current.observe(
          msg.runId,
          msg.events.map((e) => e.seq),
        );
        if (gap) {
          requestReplay(gap.runId, gap.fromSeq);
          return;
        }
      } else if (msg.type === "projectionCheck") {
        // 权威水位是副作用信号，不进投影：延迟一拍再比对，避开仍在 IPC 队列里的事件。
        if (reconcileTimerRef.current !== null) window.clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = window.setTimeout(() => {
          reconcileTimerRef.current = null;
          for (const req of planReplayRequests(conversationRef.current, msg.seqs)) {
            requestReplay(req.runId, req.fromSeq);
          }
        }, PROJECTION_RECONCILE_SETTLE_MS);
        return;
      }

      if (msg.type === "sidebarRuns") {
        sidebar.applyHostSidebarRuns(msg.runs, msg.error);
      }
      if (msg.type === "composerCatalog") {
        setCatalogSkills(msg.skills);
        setCatalogConnectors(msg.connectors);
        setCatalogExperts(msg.experts);
        setCatalogError(msg.error);
      }
      if (msg.type === "toolSelection") {
        setSessionKey(msg.sessionKey);
        setComposerSkills(msg.skills);
        setComposerConnectors(msg.connectors);
        setComposerExperts(msg.experts);
        setWorkspaceSkills(msg.workspaceSkills);
        setWorkspaceConnectors(msg.workspaceConnectors);
        setWorkspaceExperts(msg.workspaceExperts);
      }
      if (msg.type === "setFloatToolRail") {
        setFloatToolRailVisible(msg.visible);
      }
      if (msg.type === "toggleFloatToolRail") {
        toggleFloatToolRail();
      }
      dispatch({ type: "host", msg });
    });
    post({ type: "ready" });
    return () => {
      off();
      if (reconcileTimerRef.current !== null) {
        window.clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = null;
      }
    };
  }, [sidebar.applyHostSidebarRuns, setFloatToolRailVisible, toggleFloatToolRail, requestReplay]);

  useEffect(() => {
    post({ type: "requestComposerCatalog" });
  }, [state.config?.workspaceRoot, state.config?.connectors?.length]);

  const runStatusSig = useMemo(
    () => normalizeConversationState(state.conversation).runs.map((r) => `${r.runId}:${r.status}`).join("|"),
    [state.conversation],
  );
  useEffect(() => {
    if (state.connection?.status !== "connected") return;
    // Avoid blanking the strip while a new draft is being opened (refresh sets loading).
    if (awaitingDraftSnapshot) return;
    sidebar.refresh();
  }, [state.connection?.status, state.parentRunId, runStatusSig, sidebar.refresh, awaitingDraftSnapshot]);

  const conversationEmpty = normalizeConversationState(state.conversation).runs.length === 0;

  useEffect(() => {
    if (!pendingRunId) return;
    const convRuns = normalizeConversationState(state.conversation).runs;
    if (convRuns.some((r) => r.runId === pendingRunId) || sidebar.activeRunId === pendingRunId) {
      setPendingRunId(null);
    }
  }, [pendingRunId, state.conversation, sidebar.activeRunId]);

  useEffect(() => {
    if (draftSuppressed) return;
    if (conversationEmpty && !state.parentRunId && draftId === null && pendingRunId === null) {
      setDraftId(makeDraftId());
      setDraftActive(true);
    }
  }, [conversationEmpty, state.parentRunId, draftId, pendingRunId, draftSuppressed]);

  useEffect(() => {
    if (!awaitingDraftSnapshot) return;
    if (conversationEmpty) {
      setAwaitingDraftSnapshot(false);
      return;
    }
    const timer = window.setTimeout(() => setAwaitingDraftSnapshot(false), 800);
    return () => window.clearTimeout(timer);
  }, [awaitingDraftSnapshot, conversationEmpty]);

  useEffect(() => {
    if (!conversationEmpty && draftActive && !awaitingDraftSnapshot) {
      setDraftActive(false);
    }
  }, [conversationEmpty, draftActive, awaitingDraftSnapshot]);

  /**
   * `bootSession`（宿主声明「马上恢复会话」）按住首页草稿页，直到会话真的到了或超时。
   *
   * 按住期间渲染的是空时间线 + 输入框（与 Agent 主窗口打开会话时的观感一致），而不是先画一帧
   * 「新建会话」首页再跳走；超时兜底保证恢复失败时首页不会永久消失。
   */
  useEffect(() => {
    if (!bootPending) return;
    if (!conversationEmpty) {
      setBootPending(false);
      return;
    }
    const timer = window.setTimeout(() => setBootPending(false), BOOT_SESSION_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [bootPending, conversationEmpty]);

  /** Agent → IDE session sync replays on the host; clear draft tab so strip highlights the synced session. */
  useEffect(() => {
    const parent = state.parentRunId;
    const hasRuns = normalizeConversationState(state.conversation).runs.length > 0;
    if (parent || hasRuns) {
      setDraftActive(false);
    }
  }, [state.parentRunId, state.conversation]);

  const startNewDraft = useCallback(() => {
    const nextDraftId = makeDraftId();
    setDraftSuppressed(false);
    setDraftId(nextDraftId);
    setDraftActive(true);
    setPendingRunId(null);
    setAwaitingDraftSnapshot(true);
    dispatch({
      type: "host",
      msg: {
        type: "snapshot",
        conversation: EMPTY_CONVERSATION,
        parentRunId: null,
        forceSessionReset: true,
      },
    });
    post({ type: "newSession" });
  }, []);

  const stripRuns = useMemo(() => {
    if (!draftActive || !draftId) return sidebar.runs;
    const root = state.config?.workspaceRoot ?? "";
    const draft = makeSidebarDraftEntry(root, draftId, t("sessionStrip.draft"));
    return [draft, ...sidebar.runs.filter((r) => !isSidebarDraftRunId(r.runId))];
  }, [sidebar.runs, draftActive, draftId, state.config?.workspaceRoot, t]);

  const stripActiveId = useMemo(() => {
    if (draftActive && draftId) return draftId;
    return sidebar.activeRunId;
  }, [draftActive, draftId, sidebar.activeRunId]);

  const openReplayRun = useCallback((runId: string) => {
    setPendingRunId(runId);
    setDraftActive(false);
    setAwaitingDraftSnapshot(false);
    post({ type: "replayRun", runId });
  }, []);

  useEffect(() => {
    if (!draftActive || !draftId) return;
    document.querySelector<HTMLElement>(".session-strip .session-scroll")?.scrollTo({ left: 0, behavior: "smooth" });
  }, [draftActive, draftId]);

  const dismissStripRun = useCallback(
    (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        const wasActive = draftActive && draftId === run.runId;
        setDraftSuppressed(true);
        setDraftActive(false);
        setDraftId(null);
        setAwaitingDraftSnapshot(false);
        if (!wasActive) return;
        const fallback = sidebar.runs.find((r) => !isSidebarDraftRunId(r.runId) && !r.isDraft);
        if (fallback) {
          openReplayRun(fallback.runId);
          return;
        }
        dispatch({
          type: "host",
          msg: {
            type: "snapshot",
            conversation: EMPTY_CONVERSATION,
            parentRunId: null,
            forceSessionReset: true,
          },
        });
        post({ type: "newSession" });
        return;
      }
      if (run.runId === stripActiveId) {
        const fallback = sidebar.runs.find((r) => r.runId !== run.runId && !isSidebarDraftRunId(r.runId) && !r.isDraft);
        if (fallback) openReplayRun(fallback.runId);
      }
      post({ type: "dismissSidebarRun", workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
    },
    [draftActive, draftId, sidebar.runs, openReplayRun, stripActiveId],
  );

  const openStripRun = useCallback(
    (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        startNewDraft();
        return;
      }
      openReplayRun(run.runId);
    },
    [openReplayRun, startNewDraft],
  );

  // ---- 滚动链路与 Agent 主窗口同一套（useConversationScroll）----
  // 面板此前自己写了一份 stickToBottom + 裸 onScroll：没有锚定补偿（老轮次在上方位移把读者眼前的
  // 内容整套推下去 → 往上滚是一片空白/骨架），也没有 onReachTop 的成批补历史。不要再造第二遍 ——
  // 锚定、跟随置底、手势判别全在 hook 里，这里只接 onReachTop（滚到顶 → loadOlderTurns 成批补）。
  const lazyHistory = uiPrefs.conversationLazyHistory !== false;
  const lazyRequestAtRef = useRef(0);
  const onReachTop = useCallback(() => {
    if (!lazyHistory) return;
    if (!hasPendingHistory(state.conversation, state.historyDeferredRunIds)) return;
    const now = Date.now();
    if (now - lazyRequestAtRef.current < LAZY_HISTORY_REQUEST_MS) return;
    lazyRequestAtRef.current = now;
    post({ type: "loadOlderTurns" });
  }, [lazyHistory, state.conversation, state.historyDeferredRunIds]);
  const { scrollRef, onScroll, pinToBottom } = useConversationScroll(state.conversation, null, {
    sessionKey: sessionRootRunId,
    deferredRunIds: state.historyDeferredRunIds,
    onReachTop,
  });

  const current = activeRun(state.conversation);
  const contextSessionRootRunId = sessionRootRunId;
  /** First-turn prompt; used by `SessionRootBanner` while the root turn is not yet materialized. */
  const sessionRootPrompt = useMemo(
    () => normalizeConversationState(state.conversation).runs[0]?.prompt ?? null,
    [state.conversation],
  );
  const contextDebugRun = useMemo(
    () =>
      pickContextDebugRun(
        normalizeConversationState(state.conversation).runs,
        current?.runId ?? null,
        contextSessionRootRunId,
      ),
    [state.conversation, current?.runId, contextSessionRootRunId],
  );
  const workingCount = workingComposerRuns(state.conversation).length;
  const reviewCount = pendingApprovals(state.conversation).length + pendingPlans(state.conversation).length;
  const pendingQuestion = firstPendingQuestion(state.conversation);
  const pendingPlanEntry = firstPendingPlan(state.conversation);
  const composerPlanEntry = pendingPlanEntry;
  const conversationRuns = normalizeConversationState(state.conversation).runs;
  /**
   * 懒加载历史（Agent 设置 → 对话 → 显示，宿主同口径缺省开）。
   *
   * 面板的 conversation 里只有当前这一条会话链，且宿主是按链序播种骨架的，所以这里的顺序就是链序。
   */
  const conversationRunOrder = useMemo(() => conversationRuns.map((r) => r.runId), [conversationRuns]);
  const loadDeferredRun = useCallback(
    (runId: string) => post({ type: "loadRun", runId }),
    [],
  );
  // 滚到「还没回放的那一轮」就把它取回来：判据是几何上离视口最近的那一轮，视口上下两侧一视同仁，
  // 一次只推进一轮。放在这里而不是「滚到顶部」是因为骨架行很矮，一屏里能同时看见十几行。
  useDeferredRunLoader({
    scrollRef,
    runOrder: conversationRunOrder,
    deferredRunIds: state.historyDeferredRunIds,
    enabled: lazyHistory,
    onLoad: loadDeferredRun,
  });
  const pendingPlanRun = composerPlanEntry
    ? conversationRuns.find((r) => r.runId === composerPlanEntry.runId)
    : null;
  const planExecuteAfterApprove =
    uiPrefs.planApproveAutoExecute === true ||
    (pendingPlanRun != null ? planApprovesWithExecution(pendingPlanRun, conversationRuns) : false);
  const multitask = useMultitaskUi(state.conversation);

  const send = useCallback(
    (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
      pinToBottom();
      post({ type: "send", text, mode, modelId, options, sandboxScope: state.sandboxScope });
    },
    [pinToBottom, state.sandboxScope],
  );
  const continueWorking = useCallback((runId: string) => {
    post({ type: "resumeRun", runId });
  }, []);
  const setMode = useCallback((mode: UiMode) => {
    dispatch({ type: "setMode", mode });
    post({ type: "setMode", mode });
  }, []);
  const setToolSurface = useCallback((toolSurface: UiToolSurface) => {
    dispatch({ type: "setToolSurface", toolSurface });
    post({ type: "setToolSurface", toolSurface });
  }, []);
  const setSandboxScope = useCallback((sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope) => {
    dispatch({ type: "setSandboxScope", sandboxScope });
    post({ type: "setSandboxScope", sandboxScope });
  }, []);
  const setModel = useCallback((modelId: string) => {
    dispatch({ type: "setModel", modelId });
    post({ type: "setModel", modelId });
  }, []);
  const pickFile = useCallback(() => {
    dispatch({ type: "pickStarted" });
    post({ type: "pickFile" });
  }, []);
  const onPasteAttach = useCallback(async (files: File[]) => savePasteAttachments(files), []);
  const onPasteAttachError = useCallback((message: string) => {
    post({ type: "log", level: "error", message: `paste attach: ${message}` });
  }, []);
  const approve = useCallback((runId: string, callId: string, choice: ApprovalChoice, editedArgumentsJson?: string) => {
    post({ type: "approve", runId, callId, choice, editedArgumentsJson });
  }, []);
  const decidePlan = useCallback((runId: string, callId: string, choice: PlanChoice, editedPlan: string) => {
    post({ type: "approvePlan", runId, callId, choice, editedPlan });
  }, []);
  const decideQuestions = useCallback(
    (runId: string, callId: string, choice: "answer" | "skip", answer: string) => {
      post({ type: "decideQuestions", runId, callId, choice, answer });
    },
    [],
  );
  const decideModeSwitch = useCallback((runId: string, callId: string, choice: "approve" | "reject") => {
    post({ type: "decideModeSwitch", runId, callId, choice });
  }, []);
  const openRun = useCallback((runId: string) => openReplayRun(runId), [openReplayRun]);
  const openSubagentRun = useCallback((runId: string) => {
    dispatch({ type: "openSubagentDetail", runId });
    post({ type: "openSubagentRun", runId });
  }, []);
  const closeSubagentRun = useCallback(() => {
    post({ type: "closeSubagentRun" });
    dispatch({ type: "closeSubagentDetail" });
  }, []);
  const openDiff = useCallback((toolName: string, argumentsJson: string, preview: string, callId: string) => {
    post({ type: "openDiff", toolName, argumentsJson, preview, callId });
  }, []);
  const openFile = useCallback((path: string, line?: number, endLine?: number) => {
    post({ type: "openFile", path, ...(line !== undefined ? { line } : {}), ...(endLine !== undefined ? { endLine } : {}) });
  }, []);
  const openRunReview = useCallback((runId: string, checkpointId: string, paths: string[]) => {
    post({ type: "openRunReview", runId, checkpointId, paths });
  }, []);
  const restoreCheckpoint = useCallback((runId: string, checkpointId: string) => post({ type: "restoreCheckpoint", runId, checkpointId }), []);
  const cancelTool = useCallback(
    (runId: string, callId: string, mode: ToolCancelMode) => post({ type: "cancelTool", runId, callId, mode }),
    [],
  );
  const reconnect = useCallback(() => post({ type: "reconnect" }), []);
  const restartDaemon = useCallback(() => post({ type: "restartDaemon" }), []);
  const viewCompactionArchive = useCallback((compactionId: string) => {
    dispatch({ type: "compactionArchiveRequested", compactionId });
    post({ type: "requestCompactionArchive", compactionId });
  }, []);
  /** User message 「编辑 / 重试」: seed the composer, or resend immediately. */
  const reusePrompt = useCallback(
    (payload: { text: string; mode?: string; modelId?: string; mediaPaths?: string[]; action: "edit" | "retry" }) => {
      if (payload.action === "edit") {
        // 编辑只回填输入框，不动当前会话的模型 / 模式 —— 那是该历史轮次的记录，不是本轮选择。
        // 图片附件不走正文，必须一并回填，否则「编辑」会静默丢掉原图。
        setPromptSeed({ id: Date.now(), text: payload.text, mediaPaths: payload.mediaPaths });
        return;
      }
      if (payload.mode) setMode(payload.mode as UiMode);
      if (payload.modelId) setModel(payload.modelId);
      send(payload.text, (payload.mode as UiMode | undefined) ?? state.mode, state.modelId, {
        attachActiveFile: false,
        attachSelection: false,
        // 重试必须带上原消息的图片附件，否则原图不进新一轮 run。
        mediaPaths: payload.mediaPaths,
      });
    },
    [send, setMode, setModel, state.mode, state.modelId],
  );
  const openInBrowser = useCallback((path: string) => post({ type: "openInBrowser", path }), []);
  const copyFilePath = useCallback((path: string) => post({ type: "copyFilePath", path }), []);
  const openPlan = useCallback(
    (payload: { title: string; markdown: string }) =>
      post({ type: "openPlan", title: payload.title, markdown: payload.markdown }),
    [],
  );
  const openSettings = useCallback(() => post({ type: "openSettings" }), []);
  const openAttachment = useCallback((path: string) => openFile(path), [openFile]);

  const connected = state.connection?.status === "connected";
  const reconnecting =
    state.connection?.status === "connecting" || state.connection?.status === "starting";
  const daemonBlocked = state.connection?.status === "disconnected";
  const showConnectionBar = useShowConnectionBar(state.connection);

  const subagentRun = useMemo(() => resolveOverlayRun(state.subagentDetail), [state.subagentDetail]);

  const activeSessionKey = state.parentRunId ?? sidebar.activeRunId ?? sessionKey;
  const toolDefaultsKey =
    state.config?.workspaceRoot && activeSessionKey
      ? `${state.config.workspaceRoot}#${activeSessionKey}`
      : null;
  const composerConnectorOptions = catalogConnectors.length > 0 ? catalogConnectors : (state.config?.connectors ?? []);

  const onWorkspaceToolDefaultsChange = useCallback(
    (patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) => {
      // The composer patch uses `default*` names; the wire message uses the plain ones.
      post({
        type: "setWorkspaceToolDefaults",
        skills: patch.defaultSkills,
        connectors: patch.defaultConnectors,
        experts: patch.defaultExperts,
      });
    },
    [],
  );

  const onSessionToolDefaultsChange = useCallback(
    (patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) => {
      post({
        type: "setSessionToolSelection",
        sessionKey: activeSessionKey,
        skills: patch.defaultSkills,
        connectors: patch.defaultConnectors,
        experts: patch.defaultExperts,
      });
    },
    [activeSessionKey],
  );

  const setMemoryPolicy = useCallback(
    (policy: UiMemoryPolicy) => post({ type: "setMemoryPolicy", memoryPolicy: policy }),
    [],
  );

  const subagentModalProps = {
    workspaceName: state.config?.workspaceName ?? "",
    daemonBlocked,
    reconnecting,
    connectionDetail: state.connection?.detail ?? null,
    onApprove: approve,
    onDecidePlan: decidePlan,
    onDecideQuestions: decideQuestions,
    onDecideModeSwitch: decideModeSwitch,
    onOpenDiff: openDiff,
    onOpenFile: openFile,
    onOpenRunReview: openRunReview,
    loadMedia: loadAttachmentPreview,
    onOpenRun: openRun,
    onOpenSubagentRun: openSubagentRun,
    onRestoreCheckpoint: restoreCheckpoint,
    onCancelTool: cancelTool,
    onViewCompactionArchive: viewCompactionArchive,
    onRecoverConnection: reconnect,
    onOpenPlan: openPlan,
    onOpenInBrowser: openInBrowser,
    onCopyFilePath: copyFilePath,
    onReusePrompt: reusePrompt,
    onOpenSettings: openSettings,
  };

  /**
   * 空时间线（新会话）：面板展示与 Agent 首页同构的整页（大标题 + 场景 + 输入框）。
   *
   * `!bootPending` 是必须的：宿主已声明「马上恢复会话」时，这一帧的空只是回放还没到 ——
   * 少了它就会出现「先草稿页、再跳到目标会话」的两帧。
   */
  const newSessionHome = conversationEmpty && pendingRunId === null && !bootPending;

  const composer = (
    <Composer
      mode={state.mode}
      sandboxScope={state.sandboxScope}
      toolSurface={state.toolSurface}
      memoryPolicy={state.memoryPolicy ?? "inherit"}
      onMemoryPolicyChange={setMemoryPolicy}
      modelId={state.modelId}
      models={state.config?.models ?? []}
      editor={state.editor}
      parentRunId={state.parentRunId}
      disabled={state.sending}
      activeRunId={current?.runId ?? null}
      sessionId={state.conversation.runs[0]?.runId ?? null}
      reviewCount={reviewCount}
      workingCount={workingCount}
      runningRuns={multitask.running}
      mainRunId={multitask.mainRunId}
      onOpenTaskDetail={multitask.openTaskDetail}
      connected={connected}
      connectionStatus={state.connection?.status ?? null}
      picking={state.picking}
      pickedFile={state.pickedFile}
      promptSeed={promptSeed}
      composerEnterWithCtrl={uiPrefs.composerEnterWithCtrl}
      composerBusyPolicy={uiPrefs.composerBusyPolicy}
      composerQueuedSendPolicy={uiPrefs.composerQueuedSendPolicy}
      toolDefaultsKey={toolDefaultsKey}
      defaultSkills={composerSkills}
      defaultConnectors={composerConnectors}
      defaultExperts={composerExperts}
      onToolDefaultsChange={onSessionToolDefaultsChange}
      skills={catalogSkills}
      connectors={composerConnectorOptions}
      experts={catalogExperts}
      onSend={send}
      onModeChange={setMode}
      onToolSurfaceChange={setToolSurface}
      onSandboxScopeChange={setSandboxScope}
      onModelChange={setModel}
      onPickFile={pickFile}
      onCancelRun={(runId) => post({ type: "cancelRun", runId })}
      onNewSession={startNewDraft}
      onOpenSettings={openSettings}
      onManageConnectors={() => post({ type: "openConnectors" })}
      loadAttachmentPreview={loadAttachmentPreview}
      onPasteAttach={onPasteAttach}
      onPasteAttachError={onPasteAttachError}
      onOpenAttachment={openAttachment}
      pendingQuestion={pendingQuestion}
      onDecideQuestions={decideQuestions}
      pendingPlan={null}
      planExecuteAfterApprove={planExecuteAfterApprove}
      onDecidePlan={decidePlan}
    />
  );

  return (
    <div className="app nd-ui-laji">
      <Header
        config={state.config}
        connection={state.connection}
        parentRunId={state.parentRunId}
        historyOpen={state.historyOpen}
        canShare={state.conversation.runs.length > 0}
        onToggleHistory={() => {
          if (!state.historyOpen) post({ type: "requestHistory" });
          dispatch({ type: "toggleHistory" });
        }}
        onNewSession={startNewDraft}
        onAddClick={(e) => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAddMenu({ x: rect.right - 280, y: rect.bottom + 4 });
        }}
        onShare={() => post({ type: "shareSession" })}
        onShowOutput={() => post({ type: "showOutput" })}
        onReconnect={reconnect}
        floatToolRailVisible={showFloatToolRail}
        onToggleFloatToolRail={toggleFloatToolRail}
      />
      <SessionStrip
        runs={stripRuns}
        runsLoading={sidebar.loading && !(draftActive && draftId)}
        runsError={sidebar.error}
        activeRunId={stripActiveId}
        onOpenRun={openStripRun}
        onDismissRun={dismissStripRun}
        onRefresh={sidebar.refresh}
      />
      {state.historyOpen && (
        <HistoryPanel
          runs={state.history}
          currentParent={state.parentRunId}
          checkpoints={state.checkpoints}
          onClose={() => dispatch({ type: "toggleHistory", open: false })}
          onRefresh={() => post({ type: "requestHistory" })}
          onReplay={(runId) => openReplayRun(runId)}
          onContinue={(runId) => {
            setDraftActive(false);
            setAwaitingDraftSnapshot(false);
            post({ type: "continueFrom", runId });
            dispatch({ type: "toggleHistory", open: false });
          }}
          onToggleCheckpoints={(runId, open) => {
            if (open) {
              dispatch({ type: "checkpointsRequested", runId });
              post({ type: "requestCheckpoints", runId });
            } else {
              dispatch({ type: "checkpointsCollapsed", runId });
            }
          }}
          onRestore={(runId, checkpointId) => post({ type: "restoreCheckpoint", runId, checkpointId })}
        />
      )}
      {showConnectionBar && state.connection && (
        <ConnectionBar connection={state.connection} onReconnect={reconnect} />
      )}
      <ChatColumn
        contextDebugRun={contextDebugRun}
        inspectorRun={contextDebugRun}
        sessionRuns={conversationRuns}
        contextSessionKey={contextSessionRootRunId}
        sessionRootRunId={contextSessionRootRunId}
        loadModelInteractions={loadModelInteractions}
        showFloatToolRail={showFloatToolRail}
        onRequestHide={() => setFloatToolRailVisible(false)}
      >
      {newSessionHome ? (
        <NewSessionHome
          mode={state.mode}
          toolSurface={state.toolSurface}
          onModeChange={setMode}
          onToolSurfaceChange={setToolSurface}
        >
          {composer}
        </NewSessionHome>
      ) : (
      <ChatWorkspaceLayout
        scroll={
          <>
            <div
              className="nd-conversation-scroll conversation-scroll"
              ref={scrollRef}
              onScroll={onScroll}
            >
              <div className="chat-rail-wrap">
                {/* 「默认收起过程」在 Agent 设置里改，镜像到 desktop-ui-prefs.json；不接这两个 prop 面板就永远不收 */}
                <Conversation
                  conversation={state.conversation}
                  workspaceName={state.config?.workspaceName ?? ""}
                  showMemoryRows={uiPrefs.showMemoryRows}
                  showCompactRows={uiPrefs.showCompactRows}
                  conversationUsageSummary={uiPrefs.conversationUsageSummary}
                  processDefaultCollapsed={uiPrefs.processDefaultCollapsed}
                  processKeepRecentTurns={uiPrefs.processKeepRecentTurns}
                  // 长会话的挂载窗口：Agent 窗口缺省 `conversationRenderMode: "window"`（`settings.ts`
                  // 的 DEFAULT_SETTINGS），面板这里必须显式给同一个缺省——只透传 `uiPrefs` 的话，
                  // Agent 没写过 `desktop-ui-prefs.json` 该项时就落到组件的 `full`（`Conversation.tsx`
                  // 的 `props.renderMode ?? "full"`），每次提交重渲整条时间线，RUN 一多就卡。
                  renderMode={uiPrefs.conversationRenderMode ?? "window"}
                  scrollRoot={scrollRef}
                  // 宿主把靠前的轮次标成「缓加载」时，它们不再显示转圈骨架（见 Conversation 的 runPendingRows）。
                  deferredRunIds={state.historyDeferredRunIds}
                  daemonBlocked={daemonBlocked}
                  reconnecting={reconnecting}
                  connectionDetail={state.connection?.detail ?? null}
                  sessionRootRunId={contextSessionRootRunId}
                  sessionRootPrompt={sessionRootPrompt}
                  onOpenInBrowser={openInBrowser}
                  onCopyFilePath={copyFilePath}
                  onOpenPlan={openPlan}
                  onReusePrompt={reusePrompt}
                  onOpenSettings={openSettings}
                  onApprove={approve}
                  onDecidePlan={decidePlan}
                  onDecideQuestions={decideQuestions}
                  onDecideModeSwitch={decideModeSwitch}
                  onOpenDiff={openDiff}
                  onOpenFile={openFile}
                  onOpenRunReview={openRunReview}
                  loadMedia={loadAttachmentPreview}
                  onOpenRun={openRun}
                  onOpenSubagentRun={openSubagentRun}
                  parallelRuns={multitask.parallelRuns}
                  mainRunId={multitask.mainRunId}
                  onOpenParallelTask={multitask.openTaskDetail}
                  onCancelRun={(runId) => post({ type: "cancelRun", runId })}
                  onRestoreCheckpoint={restoreCheckpoint}
                  onCancelTool={cancelTool}
                  onViewCompactionArchive={viewCompactionArchive}
                  onRecoverConnection={reconnect}
                  onContinueWorking={continueWorking}
                  dockQuestionsCallId={pendingQuestion?.item.callId ?? null}
                />
              </div>
            </div>
            <ChatConversationScrollFab scrollRef={scrollRef} onJumpBottom={pinToBottom} />
          </>
        }
        turnNav={
          (uiPrefs.showTurnNav ?? true) ? (
            <ChatTurnNav
              conversation={state.conversation}
              scrollRef={scrollRef}
              sessionRootRunId={contextSessionRootRunId}
              sessionRootPrompt={sessionRootPrompt}
              deferredRunIds={state.historyDeferredRunIds}
              onRequestRun={loadDeferredRun}
            />
          ) : null
        }
        composer={composer}
      />
      )}
      <RunDetailModal
        open={state.subagentDetail.open}
        run={subagentRun}
        conversation={state.subagentDetail.conversation}
        modalTitle={t("subagent.modal.title")}
        {...subagentModalProps}
        onClose={closeSubagentRun}
        onCancelRun={(runId) => post({ type: "cancelRun", runId })}
        loadError={state.subagentDetail.error}
      />
      <RunDetailModal
        open={multitask.detailModalOpen}
        run={multitask.detailRun}
        conversation={state.conversation}
        {...subagentModalProps}
        onClose={multitask.closeTaskDetail}
        onCancelRun={(runId) => post({ type: "cancelRun", runId })}
      />
      <CompactionArchiveModal
        open={state.compactionArchive.open}
        loading={state.compactionArchive.loading}
        error={state.compactionArchive.error}
        archive={state.compactionArchive.archive}
        onClose={() => dispatch({ type: "compactionArchiveClosed" })}
      />
      </ChatColumn>
      {addMenu ? (
        <WorkspaceAddPopover
          x={addMenu.x}
          y={addMenu.y}
          workspaceName={state.config?.workspaceName ?? state.config?.workspaceRoot ?? ""}
          boundSkills={workspaceSkills}
          boundConnectors={workspaceConnectors}
          boundExperts={workspaceExperts}
          skills={catalogSkills}
          connectors={composerConnectorOptions}
          experts={catalogExperts}
          error={catalogError}
          onNewTask={startNewDraft}
          onToolDefaultsChange={onWorkspaceToolDefaultsChange}
          onManageConnectors={() => post({ type: "openConnectors" })}
          onManageExperts={() => post({ type: "openAgentWindow" })}
          onClose={() => setAddMenu(null)}
        />
      ) : null}
    </div>
  );
}
