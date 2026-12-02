// Agent session host wiring shared by the main Agent view and Editor Chat panel.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import type { ApprovalChoice, PlanChoice, SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState } from "@laji/client-core/shared/reducer";
import type { PickedFile } from "@nerve-ext/webview/state";
import type { ComposerConnectorOption, ComposerSkillOption } from "@nerve-ext/webview/components/Composer";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";
import { isImagePath } from "@laji/client-core/shared/prompt";

import type { RunListEntry } from "../../shared/run-list";
import { isSidebarDraftRunId, makeSidebarDraftEntry, sessionTaskRuns, sameWorkspace } from "../../shared/run-list";
import { isSessionDraft, sessionPane, sidebarActiveId } from "../../shared/session-view";
import type { WorkspaceState } from "../../shared/desktop-messages";
import { composerToolSelection } from "../../shared/state";
import { invoke, onDesktopEvent, onHostMessage, post, whenBridgeReady } from "../bridge";
import { loadAttachmentPreview } from "../attachment-preview";
import { useT } from "../i18n";
import { savePasteAttachments } from "../paste-attach";
import { agentSessionReducer, initialAgentSessionState } from "../state/agent-session-frame";
import { makeDraftId } from "../state/desktop";

export interface UseAgentSessionOptions {
  workspacePath: string | null;
  onError(message: string): void;
  onInfo?(message: string): void;
  /** Called after `runs:open` succeeds (main window syncs workspace selection). */
  onAfterRunOpen?: () => void | Promise<void>;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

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
  const pickSeq = useRef(0);
  const [pickedFile, setPickedFile] = useState<PickedFile | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);

  const { chat, sessionView } = state;
  const prevSessionViewRef = useRef(sessionView);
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

  useEffect(() => {
    let cancelled = false;
    let off = () => {};
    void (async () => {
      try {
        await whenBridgeReady();
        if (cancelled) return;
        off = onHostMessage((msg) => {
          if (msg.type === "notice") {
            if (msg.level === "error") opts.onError(msg.message);
            return;
          }
          let hostMsg =
            msg.type === "init" || msg.type === "snapshot"
              ? { ...msg, conversation: normalizeConversationState(msg.conversation) }
              : msg;
          if (hostMsg.type === "snapshot" || hostMsg.type === "init") {
            const raw = msg.conversation.runs.length;
            const clean = hostMsg.conversation.runs.length;
            if (clean !== raw) {
              console.warn(`[nerve:renderer] ${hostMsg.type} dropped ${raw - clean} invalid run slot(s)`);
            }
          }
          dispatch({ type: "host", msg: hostMsg });
          if (hostMsg.type === "init" || hostMsg.type === "snapshot") {
            setReady(true);
          }
        });

        const ws = await invoke("workspace:state", {});
        if (cancelled) return;
        setWorkspace(ws);
        post({
          type: "ready",
          ...(ws.session?.selectedSessionRootRunId && ws.current?.path
            ? {
                selectedSessionRootRunId: ws.session.selectedSessionRootRunId,
                selectedSessionWorkspaceRoot: ws.current.path,
              }
            : {}),
        });
        void refreshRuns();
      } catch (e) {
        opts.onError(message(e));
      }
    })();
    return () => {
      cancelled = true;
      off();
    };
  }, [opts.workspacePath, refreshRuns, opts]);

  useEffect(() => {
    let off = () => {};
    void whenBridgeReady().then(() => {
      off = onDesktopEvent((ev) => {
        if (ev.type === "workspace") setWorkspace(ev.state);
      });
    });
    return () => off();
  }, []);

  useEffect(() => {
    void refreshComposerSkills();
    void refreshComposerConnectors();
  }, [workspacePath, chat.connection?.status, refreshComposerSkills, refreshComposerConnectors]);

  const sessionRuns = useMemo(() => sessionTaskRuns(runs ?? []), [runs]);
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
        sameWorkspace(run.workspaceRoot, workspacePath)
      ) {
        return;
      }
      try {
        await invoke("runs:open", { runId: run.runId, workspaceRoot: run.workspaceRoot });
        await opts.onAfterRunOpen?.();
        await refreshRuns();
      } catch (e) {
        opts.onError(message(e));
      }
    },
    [startNewTask, sessionView, workspacePath, refreshRuns, opts],
  );

  const dismissRun = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) return;
      try {
        await invoke("runs:dismiss", { workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
        if (run.runId === sidebarActiveRunId) startNewTask();
        await refreshRuns();
      } catch (e) {
        opts.onError(message(e));
      }
    },
    [sidebarActiveRunId, startNewTask, refreshRuns, opts],
  );

  const send = useCallback(
    (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
      if (isSessionDraft(sessionView)) {
        post({ type: "send", text, mode, modelId, options, forceNewSession: true });
        return;
      }
      const sessionRootRunId = sessionView.sessionRootRunId ?? chat.conversation.runs[0]?.runId;
      post({ type: "send", text, mode, modelId, options, sessionRootRunId });
    },
    [sessionView, chat.conversation.runs],
  );

  const setMode = useCallback((mode: UiMode) => {
    dispatch({ type: "chat", action: { type: "setMode", mode } });
    post({ type: "setMode", mode });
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

  const onPasteAttach = useCallback(async (files: File[]) => {
    if (!workspacePath) throw new Error(t("home.noWorkspace"));
    return savePasteAttachments(files);
  }, [workspacePath, t]);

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

  const workspaceToolDefaults = workspacePath
    ? (workspace?.toolDefaultsByPath?.[workspacePath] ?? { skills: [], connectors: [] })
    : { skills: [], connectors: [] };
  const composerTools = composerToolSelection(workspace?.session ?? null, sidebarActiveRunId, workspaceToolDefaults);
  const toolDefaultsKey = workspacePath && sidebarActiveRunId ? `${workspacePath}#${sidebarActiveRunId}` : null;

  const persistSessionToolDefaults = useCallback(
    (patch: { defaultSkills?: string[]; defaultConnectors?: string[] }) => {
      if (!workspacePath || !sidebarActiveRunId) return;
      void (async () => {
        try {
          const ws = await invoke("session:setToolSelection", {
            path: workspacePath,
            sessionRootRunId: sidebarActiveRunId,
            skills: patch.defaultSkills,
            connectors: patch.defaultConnectors,
          });
          setWorkspace(ws);
        } catch (e) {
          opts.onError(message(e));
        }
      })();
    },
    [opts, sidebarActiveRunId, workspacePath],
  );

  const onWorkspaceToolDefaultsChange = useCallback(
    async (patch: { defaultSkills?: string[]; defaultConnectors?: string[] }) => {
      if (!workspacePath) return;
      try {
        const ws = await invoke("workspace:setToolDefaults", { path: workspacePath, ...patch });
        setWorkspace(ws);
      } catch (e) {
        opts.onError(message(e));
      }
    },
    [opts, workspacePath],
  );

  useEffect(() => {
    const prev = prevSessionViewRef.current;
    prevSessionViewRef.current = sessionView;
    if (!workspacePath) return;
    if (
      prev.phase === "draft" &&
      prev.draftId &&
      sessionView.phase === "ready" &&
      sessionView.sessionRootRunId
    ) {
      void invoke("session:migrateToolSelection", {
        path: workspacePath,
        fromSessionRootRunId: prev.draftId,
        toSessionRootRunId: sessionView.sessionRootRunId,
      }).then(
        (ws) => setWorkspace(ws),
        () => {},
      );
    }
  }, [sessionView, workspacePath]);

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
    workspaceRuns,
    sessionRuns,
    runs,
    runsError,
    current,
    sidebarActiveRunId,
    reconcileSession: () => post({ type: "reconcileSession" }),
    pane,
    inSession,
    showSessionLoading,
    sessionLoadError,
    hasConversation,
    startNewTask,
    openRun,
    dismissRun,
    send,
    setMode,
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
    loadAttachmentPreview: workspacePath ? loadAttachmentPreview : undefined,
    workspace,
    workspaceToolDefaults,
    composerTools,
    toolDefaultsKey,
    persistSessionToolDefaults,
    onWorkspaceToolDefaultsChange,
  };
}
