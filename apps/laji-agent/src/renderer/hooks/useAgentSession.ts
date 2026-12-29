// Agent session host wiring shared by the main Agent view and Editor Chat panel.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import type { ApprovalChoice, PlanChoice, SendOptions } from "@laji/client-core/shared/messages";
import type { ComposerExpertOption, EditorContext, UiMode, UiToolSurface } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState } from "@laji/client-core/shared/reducer";
import type { PickedFile } from "@nerve-ext/webview/state";
import type { ComposerConnectorOption, ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";
import { isImagePath } from "@laji/client-core/shared/prompt";
import { ProjectionWatermarks, planReplayRequests } from "@laji/ui/projection-reconcile";

import type { RunListEntry } from "../../shared/run-list";
import { isSidebarDraftRunId, makeSidebarDraftEntry, sessionTaskRuns, sameWorkspace } from "../../shared/run-list";
import { isSessionDraft, sessionPane, sidebarActiveId } from "../../shared/session-view";
import { invoke, onHostMessage, post, whenBridgeReady } from "../bridge";
import { useSendGate } from "./useSendGate";
import { loadAttachmentPreview } from "../attachment-preview";
import { useT } from "../i18n";
import { savePasteAttachments, type AttachOrigin } from "../paste-attach";
import { agentSessionReducer, initialAgentSessionState } from "../state/agent-session-frame";
import { makeDraftId } from "../state/desktop";

export type AgentSessionBootstrap = /** Agent main window — owns the ready handshake. */ "primary" | /** Editor panel — receives pushed init from main. */ "sync";

export interface UseAgentSessionOptions {
  workspacePath: string | null;
  taskTitles?: Record<string, string>;
  bootstrap: AgentSessionBootstrap;
  onError(message: string): void;
  onInfo?(message: string): void;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 收到权威水位后等多久再比对。同一轮 IPC 里排在 `projectionCheck` 前面的事件可能还在
 * 队列里没落地，立刻比对会把「在途」误判成「丢失」，触发一次无谓的整段重放。
 */
const PROJECTION_RECONCILE_SETTLE_MS = 1_000;

/** 同一个 run 两次重放请求的最小间隔（对账每 15s 一轮，避免重复请求同一条流）。 */
const PROJECTION_REPLAY_COOLDOWN_MS = 30_000;

export function useAgentSession(opts: UseAgentSessionOptions) {
  const t = useT();
  const [state, dispatch] = useReducer(agentSessionReducer, initialAgentSessionState);
  const [ready, setReady] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [runs, setRuns] = useState<RunListEntry[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [composerSkills, setComposerSkills] = useState<ComposerSkillOption[]>([]);
  const [composerConnectors, setComposerConnectors] = useState<ComposerConnectorOption[]>([]);
  const [composerExperts, setComposerExperts] = useState<ComposerExpertOption[]>([]);
  const [composerMarketExperts, setComposerMarketExperts] = useState<
    { id: string; name: string; description: string }[]
  >([]);
  const pickSeq = useRef(0);
  const onErrorRef = useRef(opts.onError);
  onErrorRef.current = opts.onError;
  const [pickedFile, setPickedFile] = useState<PickedFile | null>(null);
  const [draftSuppressed, setDraftSuppressed] = useState(false);

  // ---- 投影对账（见 @laji/ui/projection-reconcile）----
  // 帧级水位：随帧**同步**推进，用于空洞判定。React state 的提交是异步的，
  // 连续到达的两个批次会读到同一个旧水位，把正常连号误判成空洞。
  const watermarksRef = useRef(new ProjectionWatermarks());
  // 最新投影（render 期同步进 ref）：水位对账读它来回答「我有哪些 run、各自到了哪」。
  const conversationRef = useRef(state.chat.conversation);
  // 上一次为某 run 请求重放的时刻，避免对账周期性地重复请求同一条流。
  const replayRequestedAtRef = useRef(new Map<string, number>());
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 请求主机从 `fromSeq` 补齐差额（去抖：同一条流在冷却窗口内只请求一次）。 */
  const requestReplay = useCallback((runId: string, fromSeq: number): void => {
    const now = Date.now();
    if (now - (replayRequestedAtRef.current.get(runId) ?? 0) < PROJECTION_REPLAY_COOLDOWN_MS) return;
    replayRequestedAtRef.current.set(runId, now);
    post({ type: "requestReplay", runId, fromSeq });
  }, []);

  const { chat, sessionView } = state;
  conversationRef.current = chat.conversation;
  const workspacePath = opts.workspacePath;

  const refreshRuns = useCallback(async () => {
    try {
      const list = await invoke("runs:list", {});
      setRuns(list);
      setRunsError(null);
    } catch (e) {
      setRunsError(message(e));
    }
  }, []);

  const refreshComposerSkills = useCallback(async () => {
    try {
      const view = await invoke("skills:list", {});
      setComposerSkills(view.skills.filter((s) => s.enabled).map((s) => ({ name: s.name, description: s.description })));
    } catch {
      setComposerSkills([]);
    }
  }, []);

  const refreshComposerConnectors = useCallback(async () => {
    try {
      const view = await invoke("mcp:list", {});
      setComposerConnectors(mcpServersToComposerConnectors(view.servers ?? []));
    } catch {
      setComposerConnectors([]);
    }
  }, []);

  const refreshComposerExperts = useCallback(async () => {
    try {
      const [list, market] = await Promise.all([invoke("experts:list", {}), invoke("experts:market", {})]);
      setComposerExperts(
        list.experts.map((e) => ({
          id: e.id,
          name: e.name,
          description: e.description,
          kind: e.kind === "team" ? "team" : "expert",
        })),
      );
      const installed = new Set<string>(list.experts.map((e) => e.id));
      setComposerMarketExperts(
        market.experts
          .filter((e) => !installed.has(e.id))
          .map((e) => ({ id: e.id, name: e.name, description: e.description })),
      );
    } catch {
      setComposerExperts([]);
      setComposerMarketExperts([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let off = () => {};
    void (async () => {
      try {
        await whenBridgeReady();
        if (cancelled) return;
        off = onHostMessage((msg) => {
          if (msg.type === "notice") {
            if (msg.level === "error") onErrorRef.current(msg.message);
            return;
          }
          const hostMsg =
            msg.type === "init" || msg.type === "snapshot"
              ? { ...msg, conversation: normalizeConversationState(msg.conversation) }
              : msg;

          // ---- 投影对账：先按帧推进水位 / 判空洞，再交给 reducer ----
          // 顺序要紧：判出空洞的那一批必须**丢弃**（不进 reducer）。否则 `lastSeq` 会直接
          // 跳过缺口，水位从此看起来是同步的 —— 缺口就永久隐身了，而「界面不动、后台在跑」
          // 最难查的正是这种形态。
          if (hostMsg.type === "init" || hostMsg.type === "snapshot") {
            watermarksRef.current.seed(hostMsg.conversation.runs);
          } else if (hostMsg.type === "runEvent") {
            const gap = watermarksRef.current.observe(hostMsg.runId, [hostMsg.event.seq]);
            if (gap) {
              requestReplay(gap.runId, gap.fromSeq);
              return;
            }
          } else if (hostMsg.type === "runEventBatch") {
            const gap = watermarksRef.current.observe(
              hostMsg.runId,
              hostMsg.events.map((e) => e.seq),
            );
            if (gap) {
              requestReplay(gap.runId, gap.fromSeq);
              return;
            }
          } else if (hostMsg.type === "projectionCheck") {
            // 权威水位是副作用信号，不进投影：延迟一拍再比对，避开仍在 IPC 队列里的事件。
            if (reconcileTimerRef.current !== null) clearTimeout(reconcileTimerRef.current);
            reconcileTimerRef.current = setTimeout(() => {
              reconcileTimerRef.current = null;
              for (const req of planReplayRequests(conversationRef.current, hostMsg.seqs)) {
                requestReplay(req.runId, req.fromSeq);
              }
            }, PROJECTION_RECONCILE_SETTLE_MS);
            return;
          }

          dispatch({ type: "host", msg: hostMsg });
          if (hostMsg.type === "init" || hostMsg.type === "snapshot") {
            setReady(true);
          }
        });

        // Sync (Editor): re-push the focused frame only — main already holds session state; restore would loop loading.
        if (opts.bootstrap === "sync") {
          post({ type: "ready" });
        } else {
          const ws = await invoke("workspace:state", {});
          if (cancelled) return;
          post({
            type: "ready",
            ...(ws.session?.selectedSessionRootRunId && ws.current?.path
              ? {
                  selectedSessionRootRunId: ws.session.selectedSessionRootRunId,
                  selectedSessionWorkspaceRoot: ws.current.path,
                }
              : {}),
          });
        }
        void refreshRuns();
      } catch (e) {
        onErrorRef.current(message(e));
      }
    })();
    return () => {
      cancelled = true;
      if (reconcileTimerRef.current !== null) {
        clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = null;
      }
      off();
    };
    // Handshake runs once per window — never depend on `opts` (new object every render retriggers restore storms).
  }, [opts.bootstrap, refreshRuns]);

  useEffect(() => {
    void refreshComposerSkills();
    void refreshComposerConnectors();
    void refreshComposerExperts();
  }, [workspacePath, chat.connection?.status, refreshComposerSkills, refreshComposerConnectors, refreshComposerExperts]);

  const sessionRuns = useMemo(
    () => sessionTaskRuns(
      runs ?? [],
      workspacePath && opts.taskTitles ? { [workspacePath]: opts.taskTitles } : {},
      t("chat.newSession"),
    ),
    [runs, workspacePath, opts.taskTitles, t],
  );
  const workspaceRuns = useMemo(() => {
    if (!workspacePath) return [];
    const filtered = sessionRuns.filter((r) => sameWorkspace(r.workspaceRoot, workspacePath));
    const draftId = sessionView.draftId;
    if (sessionView.phase !== "draft" || !draftId) return filtered;
    const draft = makeSidebarDraftEntry(workspacePath, draftId, t("sidebar.tasks.draft"));
    return [draft, ...filtered.filter((r) => !isSidebarDraftRunId(r.runId))];
  }, [sessionRuns, workspacePath, sessionView, t]);

  const sidebarActiveRunId = sidebarActiveId(sessionView);
  const hasConversation = normalizeConversationState(chat.conversation).runs.length > 0;
  const pane = sessionPane(sessionView, hasConversation);
  const inSession = pane === "chat";
  const showSessionLoading = pane === "loading";
  const sessionLoadError = pane === "error";
  const current = activeRun(chat.conversation);

  const startNewTask = useCallback(() => {
    if (!workspacePath) return;
    setDraftSuppressed(false);
    post({ type: "newSession", draftId: makeDraftId() });
  }, [workspacePath]);

  const openRun = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        startNewTask();
        return;
      }
      if (
        sessionView.phase === "ready" &&
        sessionView.sessionRootRunId === run.runId &&
        workspacePath != null && sameWorkspace(run.workspaceRoot, workspacePath)
      ) {
        return;
      }
      try {
        await invoke("runs:open", { runId: run.runId, workspaceRoot: run.workspaceRoot });
        await refreshRuns();
      } catch (e) {
        opts.onError(message(e));
      }
    },
    [startNewTask, sessionView, workspacePath, refreshRuns, opts],
  );

  const dismissRun = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        const wasActive = isSessionDraft(sessionView) && sessionView.draftId === run.runId;
        setDraftSuppressed(true);
        if (!wasActive) return;
        const fallback = sessionRuns.find(
          (r) =>
            !r.isDraft &&
            !isSidebarDraftRunId(r.runId) &&
            workspacePath !== null &&
            sameWorkspace(r.workspaceRoot, workspacePath),
        );
        if (fallback) {
          try {
            await invoke("runs:open", { runId: fallback.runId, workspaceRoot: fallback.workspaceRoot });
          } catch (e) {
            opts.onError(message(e));
          }
        }
        await refreshRuns();
        return;
      }
      try {
        await invoke("runs:dismiss", { workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
        if (run.runId === sidebarActiveRunId) startNewTask();
        await refreshRuns();
      } catch (e) {
        opts.onError(message(e));
      }
    },
    [sessionView, sessionRuns, workspacePath, sidebarActiveRunId, startNewTask, refreshRuns, opts],
  );

  const sendGate = useSendGate();
  const send = useCallback(
    async (text: string, mode: UiMode, modelId: string, options: SendOptions): Promise<boolean> => {
      const sandboxScope = chat.sandboxScope;
      const meta = isSessionDraft(sessionView)
        ? { sandboxScope, forceNewSession: true }
        : {
            sandboxScope,
            sessionRootRunId: sessionView.sessionRootRunId ?? chat.conversation.runs[0]?.runId,
          };
      return await sendGate.send({ text, mode, modelId, options, meta });
    },
    [sessionView, chat.conversation.runs, chat.sandboxScope, sendGate.send],
  );

  const setMode = useCallback((mode: UiMode) => {
    dispatch({ type: "chat", action: { type: "setMode", mode } });
    post({ type: "setMode", mode });
  }, []);

  const setRunPolicy = useCallback((runPolicy: import("@laji/client-core/shared/run-policy").UiRunPolicyId) => {
    dispatch({ type: "chat", action: { type: "setRunPolicy", runPolicy } });
    post({ type: "setRunPolicy", runPolicy });
  }, []);

  const setSandboxScope = useCallback((sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope) => {
    dispatch({ type: "chat", action: { type: "setSandboxScope", sandboxScope } });
    post({ type: "setSandboxScope", sandboxScope });
  }, []);

  const setMemoryPolicy = useCallback(
    (memoryPolicy: import("@laji/client-core/shared/run-policy").UiMemoryPolicy) => {
      dispatch({ type: "chat", action: { type: "setMemoryPolicy", memoryPolicy } });
      post({ type: "setMemoryPolicy", memoryPolicy });
    },
    []
  );

  const setToolSurface = useCallback((toolSurface: UiToolSurface) => {
    dispatch({ type: "chat", action: { type: "setToolSurface", toolSurface } });
    post({ type: "setToolSurface", toolSurface });
  }, []);

  const setModel = useCallback((modelId: string) => {
    dispatch({ type: "chat", action: { type: "setModel", modelId } });
    post({ type: "setModel", modelId });
  }, []);

  const applyPick = useCallback((path: string) => {
    pickSeq.current += 1;
    setPickedFile({ id: pickSeq.current, path });
    setFilePickerOpen(false);
  }, []);

  const onPasteAttach = useCallback(async (files: File[], origin: AttachOrigin = "paste", extraPaths?: string[]) => {
    if (!workspacePath) throw new Error(t("home.noWorkspace"));
    const { paths, directories, failures } = await savePasteAttachments(files, extraPaths, origin);
    // 多张里有一张读不到时，其余附件照常加上，失败的合成一句。
    if (failures.length === 1) opts.onError(failures[0]!);
    else if (failures.length > 1) opts.onError(failures.join("\n"));
    // 文件夹不是附件：直接开成工作区，主进程会把新的 workspace 帧推给两个窗口。
    const dropped = directories[0];
    if (dropped !== undefined) {
      await invoke("workspace:open", { path: dropped });
      return [];
    }
    return paths;
  }, [workspacePath, t, opts.onError]);

  /** 缩略图按「当前工作区」读：路径是工作区相对的，切了工作区必须按新根重读，
   * 否则命中上一工作区的缓存或读不到文件（只剩「无法预览图片」）。 */
  const loadPreviewForWorkspace = useCallback(
    (path: string) =>
      workspacePath === null ? Promise.resolve(null) : loadAttachmentPreview(workspacePath, path),
    [workspacePath],
  );

  const pushEditorContext = useCallback((editor: EditorContext) => {
    void invoke("editor:context", { editor });
  }, []);

  useEffect(() => {
    if (!isSessionDraft(sessionView)) return;
    pushEditorContext(EMPTY_EDITOR_CONTEXT);
    setPickedFile(null);
  }, [sessionView.phase, sessionView.draftId, pushEditorContext]);

  const connectionStatus = chat.connection?.status ?? null;
  useEffect(() => {
    void refreshRuns();
  }, [connectionStatus, current?.runId, current?.status, workspacePath, refreshRuns]);

  /**
   * 自报「本窗口在读哪条会话」。
   *
   * 帧是广播的，但「哪些轮次我还没读过」是两个窗口各自的账：不报身份的话，主进程只会把补历史的
   * 请求算到主窗口头上，编辑器窗口抢不到延迟队列就永远停在「会话加载中…」。
   * 主窗口（`primary`）本来就靠 activate 握手登记，这里只补编辑器窗口。
   */
  useEffect(() => {
    if (opts.bootstrap !== "sync") return;
    if (!ready) return;
    post({ type: "readerSession", sessionRootRunId: sessionView.sessionRootRunId ?? null });
  }, [opts.bootstrap, ready, sessionView.sessionRootRunId]);

  return {
    ready,
    chat,
    sessionView,
    historyOpen,
    setHistoryOpen,
    filePickerOpen,
    setFilePickerOpen,
    pickedFile,
    applyPick,
    composerSkills,
    composerConnectors,
    composerExperts,
    composerMarketExperts,
    refreshComposerExperts,
    workspaceRuns,
    runs,
    runsError,
    sidebarActiveRunId,
    pane,
    inSession,
    showSessionLoading,
    sessionLoadError,
    hasConversation,
    startNewTask,
    openRun,
    dismissRun,
    send,
    sendGate,
    setMode,
    setRunPolicy,
    setSandboxScope,
    setMemoryPolicy,
    setToolSurface,
    setModel,
    onPasteAttach,
    refreshRuns,
    dispatch,
    approve: (runId: string, callId: string, choice: ApprovalChoice) => post({ type: "approve", runId, callId, choice }),
    decidePlan: (runId: string, callId: string, choice: PlanChoice, editedPlan: string) =>
      post({ type: "approvePlan", runId, callId, choice, editedPlan }),
    decideQuestions: (runId: string, callId: string, choice: "answer" | "skip", answer: string) =>
      post({ type: "decideQuestions", runId, callId, choice, answer }),
    decideModeSwitch: (runId: string, callId: string, choice: "approve" | "reject") =>
      post({ type: "decideModeSwitch", runId, callId, choice }),
    openRunById: (runId: string) => post({ type: "replayRun", runId }),
    openSubagentRun: (runId: string) => {
      dispatch({ type: "chat", action: { type: "openSubagentDetail", runId } });
      post({ type: "openSubagentRun", runId });
    },
    closeSubagentRun: () => {
      post({ type: "closeSubagentRun" });
      dispatch({ type: "chat", action: { type: "closeSubagentDetail" } });
    },
    openDiff: (toolName: string, argumentsJson: string, preview: string, callId: string) =>
      post({ type: "openDiff", toolName, argumentsJson, preview, callId }),
    restoreCheckpoint: (runId: string, checkpointId: string) => post({ type: "restoreCheckpoint", runId, checkpointId }),
    reloadSelectedSession: async (runId: string) => {
      if (!workspacePath) return;
      const entry = sessionRuns.find((r) => r.runId === runId && sameWorkspace(r.workspaceRoot, workspacePath));
      if (!entry) {
        opts.onError(t("session.openTimeout"));
        return;
      }
      await openRun(entry);
    },
    openAttachment: (path: string, onOpenFile: (path: string) => void) => {
      if (isImagePath(path)) {
        onOpenFile(path);
        return;
      }
      void invoke("files:read", { path }).then(
        (file) => {
          if (file.binary) void invoke("files:openExternal", { path });
          else onOpenFile(path);
        },
        () => void invoke("files:openExternal", { path }),
      );
    },
    loadAttachmentPreview: workspacePath ? loadPreviewForWorkspace : undefined,
  };
}
