// Desktop shell: sidebar + (home | chat | settings) + optional right panel, with
// the global keyboard map. Session state comes from the main process over the
// upstream host-message protocol, so the chat itself is the extension's UI.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ApprovalChoice, PlanChoice, SendOptions } from "@laji/client-core/shared/messages";
import type { EditorContext, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState } from "@laji/client-core/shared/reducer";
import type { PickedFile } from "@nerve-ext/webview/state";
import type { ComposerSkillOption, ComposerConnectorOption } from "@nerve-ext/webview/components/Composer";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";
import { isImagePath } from "@laji/client-core/shared/prompt";

import type { RunListEntry } from "../shared/run-list";
import { isSidebarDraftRunId, makeSidebarDraftEntry, sessionTaskRuns, sameWorkspace } from "../shared/run-list";
import { isSessionDraft, sessionPane, sidebarActiveId } from "../shared/session-view";
import type { DesktopSettings } from "../shared/settings";
import { resolveTheme } from "../shared/settings";
import { invoke, onDesktopEvent, onHostMessage, post, whenBridgeReady } from "./bridge";
import { ChatView } from "./components/ChatView";
import { ConfirmDialog } from "./components/ConfirmDialog";
import type { PaletteCommand } from "./components/CommandPalette";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectorsView } from "./components/ConnectorsView";
import { SkillsView } from "./components/SkillsView";
import { WorkshopView } from "./components/WorkshopView";
import { FilePicker } from "./components/FilePicker";
import { HomeView } from "./components/HomeView";
import { InlineEditDialog } from "./components/InlineEditDialog";
import { Launchpad } from "./components/Launchpad";
import { PanelView } from "./components/PanelView";
import { SettingsDialog } from "./components/SettingsDialog";
import { Sidebar } from "./components/Sidebar";
import { UsageView } from "./components/UsageView";
import { makeWebviewI18n, resolveWebviewLocale, WebviewI18nProvider } from "@nerve-ext/webview/i18n";
import { MarkdownRendererProvider } from "@laji/ui/markdown-provider";
import { usePreciseDragSelect } from "@laji/ui/hooks/usePreciseDragSelect";
import { I18nContext, makeI18n } from "./i18n";
import { savePasteAttachments } from "./paste-attach";
import { loadAttachmentPreview } from "./attachment-preview";
import { desktopReducer, initialDesktopState, makeDraftId } from "./state/desktop";
import { UiStyleProvider } from "@nerve-ext/webview/ui-style";
const TOAST_MS = 4_000;
const DESKTOP_UI_STYLE = "cortex" as const;

export function App() {
  usePreciseDragSelect();
  const [state, dispatch] = useReducer(desktopReducer, initialDesktopState);
  const [dismissConfirm, setDismissConfirm] = useState<RunListEntry | null>(null);
  const [dismissBusy, setDismissBusy] = useState(false);
  const [pickedFile, setPickedFile] = useState<PickedFile | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [composerSkills, setComposerSkills] = useState<ComposerSkillOption[]>([]);
  const [composerConnectors, setComposerConnectors] = useState<ComposerConnectorOption[]>([]);
  const [inlineEditOpen, setInlineEditOpen] = useState(false);
  const pickSeq = useRef(0);
  // Route to render behind the settings dialog (settings is a modal, not a page).
  const lastRouteRef = useRef(state.route);
  const i18n = useMemo(() => makeI18n(state.settings.locale), [state.settings.locale]);
  const webviewT = useMemo(
    () => makeWebviewI18n(resolveWebviewLocale(state.settings.locale)).t,
    [state.settings.locale],
  );
  const t = i18n.t;
  const theme = resolveTheme(state.settings.theme, state.systemDark);
  const workspace = state.workspace?.current ?? null;
  const workspaceRoot = workspace?.path ?? null;
  /**
   * Thumbnails are read with a workspace-relative path, and the main process resolves it against
   * the workspace that is open *now*. Bind the loader to that same root so a chip restored from
   * another workspace re-reads under its own root instead of showing an empty card.
   */
  const loadPreviewForWorkspace = useCallback(
    (path: string) => (workspaceRoot === null ? Promise.resolve(null) : loadAttachmentPreview(workspaceRoot, path)),
    [workspaceRoot],
  );

  // ---------------------------------------------------------------- plumbing

  useEffect(() => {
    let cancelled = false;
    let offHost = () => {};
    let offDesktop = () => {};
    void (async () => {
      try {
        const b = await whenBridgeReady();
        if (cancelled) return;
        document.documentElement.dataset.platform = b.platform;
        offHost = onHostMessage((msg) => {
          if (msg.type === "notice") {
            if (msg.level === "error") dispatch({ type: "toast", level: "error", message: msg.message });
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
          dispatch({ type: "chat", action: { type: "host", msg: hostMsg } });
        });
        offDesktop = onDesktopEvent((event) => {
          dispatch({ type: "desktop", event });
          if (event.type === "command" && event.command === "newTask") {
            dispatch({ type: "route", route: "main" });
            post({ type: "newSession", draftId: makeDraftId() });
          }
        });
        const settings = await invoke("settings:get", {});
        if (cancelled) return;
        dispatch({ type: "settings", settings });
        const ws = await invoke("workspace:state", {});
        if (cancelled) return;
        dispatch({ type: "workspace", state: ws });
        post({
          type: "ready",
          ...(ws.session?.selectedSessionRootRunId && ws.current?.path
            ? {
                selectedSessionRootRunId: ws.session.selectedSessionRootRunId,
                selectedSessionWorkspaceRoot: ws.current.path,
              }
            : {}),
        });
      } catch {
        /* preload never appeared — leave empty shell rather than crash React */
      }
    })();
    return () => {
      cancelled = true;
      offHost();
      offDesktop();
    };
    // Subscriptions and the initial fetches run once for the lifetime of the window.
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = DESKTOP_UI_STYLE;
  }, []);

  useEffect(() => {
    document.documentElement.lang = state.settings.locale;
  }, [state.settings.locale]);

  useEffect(() => {
    if (!state.toast) return;
    const timer = setTimeout(() => dispatch({ type: "dismissToast" }), TOAST_MS);
    return () => clearTimeout(timer);
  }, [state.toast]);

  const refreshComposerSkills = useCallback(() => {
    void invoke("skills:list", {})
      .then((view) => {
        setComposerSkills(
          view.skills
            .filter((s) => s.enabled)
            .map((s) => ({ name: s.name, description: s.description })),
        );
      })
      .catch(() => setComposerSkills([]));
  }, []);

  const refreshComposerConnectors = useCallback(() => {
    void invoke("mcp:list", {})
      .then((view) => {
        setComposerConnectors(mcpServersToComposerConnectors(view.servers ?? []));
      })
      .catch(() => setComposerConnectors([]));
  }, []);

  useEffect(() => {
    refreshComposerSkills();
    refreshComposerConnectors();
  }, [refreshComposerSkills, refreshComposerConnectors, workspace?.path, state.route, state.chat.connection?.status]);

  const openSkillsPage = useCallback(() => dispatch({ type: "route", route: "skills" }), []);
  const openConnectorsPage = useCallback(() => dispatch({ type: "route", route: "connectors" }), []);

  const notify = useCallback((level: "info" | "error", message: string) => dispatch({ type: "toast", level, message }), []);

  const uploadSkillFromComposer = useCallback(async () => {
    try {
      const picked = await invoke("skills:pickUpload", {});
      if (!picked) return;
      const scope = workspace?.path ? ("workspace" as const) : ("global" as const);
      await invoke("skills:upload", { sourcePath: picked, scope });
      refreshComposerSkills();
      notify("info", t("skills.uploaded"));
    } catch (e) {
      notify("error", t("error.generic", { detail: message(e) }));
    }
  }, [workspace?.path, refreshComposerSkills, notify, t]);
  const onPanelError = useCallback((message: string) => notify("error", message), [notify]);

  const refreshWorkspace = useCallback(async () => {
    try {
      const ws = await invoke("workspace:state", {});
      dispatch({ type: "workspace", state: ws });
    } catch (e) {
      notify("error", t("error.generic", { detail: message(e) }));
    }
  }, [notify, t]);

  const refreshRuns = useCallback(async () => {
    try {
      const runs = await invoke("runs:list", {});
      dispatch({ type: "runs", runs });
    } catch (e) {
      dispatch({ type: "runsError", error: message(e) });
    }
  }, []);

  const current = activeRun(state.chat.conversation);

  const openBlankComposer = useCallback(() => {
    dispatch({ type: "route", route: "main" });
    if (state.workspace?.current) {
      post({ type: "newSession", draftId: makeDraftId() });
    }
  }, [state.workspace?.current]);

  const startNewSession = useCallback(() => {
    openBlankComposer();
  }, [openBlankComposer]);

  // Refresh the task list on connection changes, run activity, and status transitions.
  const connectionStatus = state.chat.connection?.status ?? null;
  const runActive = current !== null;
  const runStatusSig = useMemo(
    () => normalizeConversationState(state.chat.conversation).runs.map((r) => `${r.runId}:${r.status}`).join("|"),
    [state.chat.conversation],
  );
  useEffect(() => {
    void refreshRuns();
  }, [connectionStatus, runActive, runStatusSig, state.workspace?.current?.path, refreshRuns]);

  const sessionRuns = useMemo(() => sessionTaskRuns(state.runs ?? []), [state.runs]);
  const sidebarRuns = useMemo(() => {
    const runs = sessionRuns;
    const draftId = state.sessionView.draftId;
    if (state.sessionView.phase !== "draft" || !draftId || !workspace) return runs;
    const draft = makeSidebarDraftEntry(workspace.path, draftId, t("sidebar.tasks.draft"));
    return [draft, ...runs.filter((r) => !isSidebarDraftRunId(r.runId))];
  }, [sessionRuns, state.sessionView, workspace, t]);

  // ---------------------------------------------------------------- actions

  const pickWorkspace = useCallback(async () => {
    try {
      const picked = await invoke("workspace:pick", {});
      if (picked === null) return;
      const ws = await invoke("workspace:open", { path: picked });
      dispatch({ type: "workspace", state: ws });
      void refreshRuns();
    } catch (e) {
      notify("error", message(e));
    }
  }, [notify, refreshRuns]);

  const openWorkspace = useCallback(
    async (path: string) => {
      try {
        const ws = await invoke("workspace:open", { path });
        dispatch({ type: "workspace", state: ws });
        void refreshRuns();
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, refreshRuns],
  );

  const removeWorkspace = useCallback(
    async (path: string) => {
      try {
        const ws = await invoke("workspace:remove", { path });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const reorderWorkspaces = useCallback(
    async (paths: string[]) => {
      try {
        const ws = await invoke("workspace:reorder", { paths });
        dispatch({ type: "workspace", state: ws });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify],
  );

  const reloadSelectedSession = useCallback(
    async (runId: string) => {
      const wsPath = state.workspace?.current?.path;
      const entry = sessionRuns.find(
        (r) => r.runId === runId && wsPath !== undefined && sameWorkspace(r.workspaceRoot, wsPath),
      );
      if (!entry || !wsPath) {
        notify("error", t("session.openTimeout"));
        return;
      }
      try {
        await invoke("runs:open", { runId: entry.runId, workspaceRoot: entry.workspaceRoot });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, sessionRuns, state.workspace?.current?.path, t],
  );

  /** Open a run from the sidebar: host loads atomically and pushes sessionView + snapshot. */
  const openRun = useCallback(
    async (run: RunListEntry) => {
      if (run.isDraft || isSidebarDraftRunId(run.runId)) {
        openBlankComposer();
        return;
      }
      const ws = state.workspace?.current?.path;
      if (
        state.sessionView.phase === "ready" &&
        state.sessionView.sessionRootRunId === run.runId &&
        sameWorkspace(run.workspaceRoot, ws)
      ) {
        return;
      }
      dispatch({ type: "route", route: "main" });
      try {
        await invoke("runs:open", { runId: run.runId, workspaceRoot: run.workspaceRoot });
        const wsState = await invoke("workspace:state", {});
        dispatch({ type: "workspace", state: wsState });
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, openBlankComposer, state.sessionView, state.workspace?.current?.path],
  );

  const hasConversation = normalizeConversationState(state.chat.conversation).runs.length > 0;

  const beginNewTaskInWorkspace = useCallback(
    async (path: string) => {
      const currentPath = state.workspace?.current?.path ?? null;
      if (currentPath === null || !sameWorkspace(path, currentPath)) {
        try {
          const ws = await invoke("workspace:open", { path });
          dispatch({ type: "workspace", state: ws });
        } catch (e) {
          notify("error", message(e));
          return;
        }
      }
      openBlankComposer();
    },
    [state.workspace, notify, openBlankComposer],
  );

  /** Sidebar「+」: open home composer; blank draft is created only when the user sends. */
  const newTaskInWorkspace = useCallback(
    (path: string) => {
      void beginNewTaskInWorkspace(path);
    },
    [beginNewTaskInWorkspace],
  );

  const saveSettings = useCallback(
    async (settings: DesktopSettings) => {
      try {
        const saved = await invoke("settings:set", { settings });
        dispatch({ type: "settings", settings: saved });
        notify("info", t("settings.saved"));
      } catch (e) {
        notify("error", message(e));
      }
    },
    [notify, t],
  );

  const applyPick = useCallback((path: string) => {
    pickSeq.current += 1;
    setPickedFile({ id: pickSeq.current, path });
    dispatch({ type: "filePicker", open: false });
  }, []);

  const attachPath = useCallback(
    (path: string) => {
      applyPick(path);
      dispatch({ type: "route", route: "main" });
    },
    [applyPick],
  );

  const onPasteAttach = useCallback(async (files: File[]) => {
    if (!workspace) throw new Error(t("home.noWorkspace"));
    return savePasteAttachments(files);
  }, [workspace, t]);

  const onPasteAttachError = useCallback(
    (detail: string) => {
      notify("error", webviewT("composer.paste.failed", { detail }));
    },
    [notify, webviewT],
  );

  const openAttachment = useCallback(
    (path: string) => {
      if (isImagePath(path)) {
        dispatch({ type: "openFile", path });
        return;
      }
      void invoke("files:read", { path }).then(
        (file) => {
          if (file.binary) {
            void invoke("files:openExternal", { path });
            return;
          }
          dispatch({ type: "openFile", path });
        },
        () => void invoke("files:openExternal", { path }),
      );
    },
    [],
  );

  const send = useCallback(
    (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
      // The frame decides where the turn goes: a draft is not bound to a session yet, so the host
      // opens one; anything else names the session to append to. The host switches the pane by
      // sending the new frame, so there is nothing to set here.
      const sandboxScope = state.chat.sandboxScope;
      if (isSessionDraft(state.sessionView)) {
        post({ type: "send", text, mode, modelId, options, sandboxScope, forceNewSession: true });
        return;
      }
      const sessionRootRunId = state.sessionView.sessionRootRunId ?? state.chat.conversation.runs[0]?.runId;
      post({ type: "send", text, mode, modelId, options, sessionRootRunId, sandboxScope });
    },
    [state.sessionView, state.chat.conversation.runs, state.chat.sandboxScope],
  );
  const resumeBudget = useCallback((runId: string) => {
    post({ type: "resumeBudget", runId });
  }, []);
  const setMode = useCallback((mode: UiMode) => {
    dispatch({ type: "chat", action: { type: "setMode", mode } });
    post({ type: "setMode", mode });
  }, []);
  const setSandboxScope = useCallback((sandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope) => {
    dispatch({ type: "chat", action: { type: "setSandboxScope", sandboxScope } });
    post({ type: "setSandboxScope", sandboxScope });
  }, []);
  const setModel = useCallback((modelId: string) => {
    dispatch({ type: "chat", action: { type: "setModel", modelId } });
    post({ type: "setModel", modelId });
  }, []);
  const approve = useCallback((runId: string, callId: string, choice: ApprovalChoice) => post({ type: "approve", runId, callId, choice }), []);
  const decidePlan = useCallback(
    (runId: string, callId: string, choice: PlanChoice, editedPlan: string) => post({ type: "approvePlan", runId, callId, choice, editedPlan }),
    [],
  );
  const decideQuestions = useCallback(
    (runId: string, callId: string, choice: "answer" | "skip", answer: string) =>
      post({ type: "decideQuestions", runId, callId, choice, answer }),
    [],
  );
  const decideModeSwitch = useCallback(
    (runId: string, callId: string, choice: "approve" | "reject") => post({ type: "decideModeSwitch", runId, callId, choice }),
    [],
  );
  /** Open a run by id (plan continuation) through history replay. */
  const openRunById = useCallback((runId: string) => post({ type: "replayRun", runId }), []);
  const openSubagentRun = useCallback((runId: string) => {
    dispatch({ type: "chat", action: { type: "openSubagentDetail", runId } });
    post({ type: "openSubagentRun", runId });
  }, []);
  const closeSubagentRun = useCallback(() => {
    post({ type: "closeSubagentRun" });
    dispatch({ type: "chat", action: { type: "closeSubagentDetail" } });
  }, []);
  const openDiff = useCallback(
    (toolName: string, argumentsJson: string, preview: string, callId: string) => post({ type: "openDiff", toolName, argumentsJson, preview, callId }),
    [],
  );
  const openFile = useCallback(
    (path: string, line?: number, endLine?: number) => dispatch({ type: "openFile", path, line, endLine }),
    [],
  );
  const restoreCheckpoint = useCallback((runId: string, checkpointId: string) => post({ type: "restoreCheckpoint", runId, checkpointId }), []);
  const cancelTool = useCallback(
    (runId: string, callId: string, mode: import("@laji/client-core/shared/messages").ToolCancelMode) =>
      post({ type: "cancelTool", runId, callId, mode }),
    [],
  );

  const pushEditorContext = useCallback((editor: EditorContext) => {
    void invoke("editor:context", { editor });
  }, []);

  useEffect(() => {
    if (!isSessionDraft(state.sessionView)) return;
    pushEditorContext(EMPTY_EDITOR_CONTEXT);
    setPickedFile(null);
  }, [state.sessionView.phase, state.sessionView.draftId, pushEditorContext]);

  // ---------------------------------------------------------------- keyboard

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        dispatch({ type: "route", route: "main" });
        const wsPath = state.workspace?.current?.path;
        if (wsPath) {
          startNewSession();
        } else {
          void pickWorkspace();
        }
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setInlineEditOpen(true);
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        dispatch({ type: "palette", open: !state.paletteOpen });
      } else if (mod && e.key === ",") {
        e.preventDefault();
        dispatch({ type: "route", route: state.route === "settings" ? "main" : "settings" });
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        dispatch({ type: "toggleSidebar" });
      } else if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        dispatch({ type: "togglePanel" });
      } else if (e.key === "Escape") {
        // Overlays own Escape: the palette/file picker close themselves and the
        // settings dialog closes itself — no run cancel from behind them.
        if (state.paletteOpen || state.filePickerOpen || state.route === "settings") return;
        if (current) {
          e.preventDefault();
          post({ type: "cancelRun", runId: current.runId });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.paletteOpen, state.filePickerOpen, state.route, state.workspace?.current?.path, current, pickWorkspace, startNewSession]);

  // ---------------------------------------------------------------- palette

  const sidebarActiveRunId = sidebarActiveId(state.sessionView);

  const requestDismissRun = useCallback((run: RunListEntry) => {
    setDismissConfirm(run);
  }, []);

  const executeDismissRun = useCallback(async () => {
    const run = dismissConfirm;
    if (!run) return;
    setDismissBusy(true);
    try {
      await invoke("runs:dismiss", { workspaceRoot: run.workspaceRoot, sessionRootRunId: run.runId });
      if (run.runId === sidebarActiveRunId) {
        openBlankComposer();
      }
      await refreshRuns();
      setDismissConfirm(null);
    } catch (e) {
      notify("error", message(e));
    } finally {
      setDismissBusy(false);
    }
  }, [sidebarActiveRunId, dismissConfirm, notify, openBlankComposer, refreshRuns]);

  const dismissRun = requestDismissRun;

  const commands = useMemo<PaletteCommand[]>(
    () => [
      { id: "inlineEdit", labelKey: "cmd.inlineEdit", run: () => setInlineEditOpen(true) },
      { id: "newTask", labelKey: "cmd.newTask", run: () => startNewSession() },
      { id: "settings", labelKey: "cmd.settings", run: () => dispatch({ type: "route", route: "settings" }) },
      { id: "usage", labelKey: "cmd.usage", run: () => dispatch({ type: "route", route: "usage" }) },
      { id: "pickWorkspace", labelKey: "cmd.pickWorkspace", run: () => void pickWorkspace() },
      { id: "toggleSidebar", labelKey: "cmd.toggleSidebar", run: () => dispatch({ type: "toggleSidebar" }) },
      { id: "togglePanel", labelKey: "cmd.togglePanel", run: () => dispatch({ type: "togglePanel" }) },
      { id: "showTerminal", labelKey: "cmd.showTerminal", run: () => dispatch({ type: "togglePanel", open: true, tab: "terminal" }) },
      { id: "showTree", labelKey: "cmd.showTree", run: () => dispatch({ type: "togglePanel", open: true, tab: "tree" }) },
      { id: "restartDaemon", labelKey: "cmd.restartDaemon", run: () => post({ type: "restartDaemon" }) },
      { id: "stopRun", labelKey: "cmd.stopRun", run: () => current && post({ type: "cancelRun", runId: current.runId }) },
    ],
    [pickWorkspace, current, startNewSession],
  );

  // ---------------------------------------------------------------- render

  // One decision, taken from the frame and its rows (see `sessionPane`), then spread over the
  // three flags the layout below already reads.
  const pane = sessionPane(state.sessionView, hasConversation);
  const sessionLoadError = pane === "error";
  const showSessionLoading = pane === "loading";
  const inSession = pane === "chat";
  const selectedSession = sessionRuns.find(
    (r) =>
      state.sessionView.sessionRootRunId !== null &&
      r.runId === state.sessionView.sessionRootRunId &&
      workspace !== null &&
      sameWorkspace(r.workspaceRoot, workspace.path),
  );
  const conversationTitle =
    state.sessionView.title ?? selectedSession?.title ?? state.chat.conversation.runs[0]?.prompt ?? "";

  // Settings is a modal dialog, so the route it was opened from keeps rendering
  // behind the overlay. `settings` itself never becomes the back layer.
  if (state.route !== "settings") lastRouteRef.current = state.route;
  const behindRoute = state.route === "settings" ? lastRouteRef.current : state.route;

  return (
    <I18nContext.Provider value={i18n}>
      <WebviewI18nProvider locale={resolveWebviewLocale(state.settings.locale)}>
      <MarkdownRendererProvider>
      <UiStyleProvider value={DESKTOP_UI_STYLE}>
      <div className="nd-root nd-ui-laji">
        {state.sidebarOpen && (
          <Sidebar
            workspace={state.workspace}
            runs={sidebarRuns}
            runsError={state.runsError}
            activeRunId={sidebarActiveRunId}
            route={state.route}
            connection={state.chat.connection}
            settings={state.settings}
            onNewTaskInWorkspace={(path) => void newTaskInWorkspace(path)}
            onStartNewTask={() => startNewSession()}
            onNavigate={(route) => dispatch({ type: "route", route })}
            onOpenRun={(run) => void openRun(run)}
            onDismissRun={(run) => void dismissRun(run)}
            onOpenWorkspace={(p) => void openWorkspace(p)}
            onRemoveWorkspace={(p) => void removeWorkspace(p)}
            onReorderWorkspaces={(paths) => void reorderWorkspaces(paths)}
            onPickWorkspace={() => void pickWorkspace()}
            onRefreshRuns={() => void refreshRuns()}
            onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
            onDaemonClick={() => post({ type: "reconnect" })}
          />
        )}

        <main className="nd-main">
          <div className="nd-topbar">
            <button className="icon-btn" title={t("sidebar.collapse")} onClick={() => dispatch({ type: "toggleSidebar" })}>
              <Icon name="chevron" size={13} className={`chev ${state.sidebarOpen ? "" : "open"}`} />
            </button>
            <span className="nd-topbar-title">
              {behindRoute === "connectors" || behindRoute === "skills" || behindRoute === "workshop"
                ? t("workshop.title")
                : behindRoute === "usage"
                  ? t("usage.title")
                  : showSessionLoading
                    ? t("session.loading")
                    : selectedSession?.title ?? (inSession ? conversationTitle : t("app.name"))}
            </span>
            {workspace && (
              <span className="muted" title={workspace.path}>
                {workspace.name}
              </span>
            )}
            <span className="spacer" />
            {behindRoute === "main" && (
              <button className="icon-btn" title={t("panel.toggle")} onClick={() => dispatch({ type: "togglePanel" })}>
                <Icon name="diff" size={13} />
              </button>
            )}
          </div>

          <div className="nd-body">
            <div className="nd-column">
              {behindRoute === "connectors" ? (
                <ConnectorsView
                  onNotify={notify}
                  onNavigate={(route) => dispatch({ type: "route", route })}
                  onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
                />
              ) : behindRoute === "skills" ? (
                <SkillsView
                  workspacePath={workspace?.path ?? null}
                  onNotify={notify}
                  onNavigate={(route) => dispatch({ type: "route", route })}
                  onComingSoon={(feature) => notify("info", t("sidebar.comingSoon", { feature }))}
                />
              ) : behindRoute === "workshop" ? (
                <WorkshopView
                  onNotify={notify}
                  onNavigate={(route) => dispatch({ type: "route", route })}
                />
              ) : behindRoute === "usage" ? (
                <UsageView workspacePath={workspace?.path ?? null} onNotify={notify} />
              ) : showSessionLoading ? (
                <div className="session-loading" role="status">
                  <span className="spinner" aria-hidden />
                  <span>{t("session.loading")}</span>
                </div>
              ) : sessionLoadError ? (
                <div className="session-empty-recovery">
                  <h2>{t("session.empty.title")}</h2>
                  <p className="muted">{state.sessionView.error ?? t("session.empty.body")}</p>
                  <div className="session-empty-actions">
                    <button
                      type="button"
                      className="ant-btn ant-btn-primary"
                      onClick={() => {
                        const runId = state.sessionView.sessionRootRunId;
                        if (!runId) return;
                        void reloadSelectedSession(runId);
                      }}
                    >
                      {t("session.empty.retry")}
                    </button>
                    <button type="button" className="ant-btn" onClick={() => startNewSession()}>
                      {t("session.empty.newTask")}
                    </button>
                  </div>
                </div>
              ) : inSession ? (
                <ChatView
                  chat={state.chat}
                  selectedSessionRootRunId={state.sessionView.sessionRootRunId}
                  selectedSessionPrompt={state.sessionView.title ?? selectedSession?.prompt ?? null}
                  historyOpen={historyOpen}
                  pickedFile={pickedFile}
                  picking={state.filePickerOpen}
                  onSend={send}
                  onModeChange={setMode}
                  onSandboxScopeChange={setSandboxScope}
                  onModelChange={setModel}
                  onPickFile={() => dispatch({ type: "filePicker", open: true })}
                  onPasteAttach={workspace ? onPasteAttach : undefined}
                  onPasteAttachError={onPasteAttachError}
                  onOpenAttachment={workspace ? openAttachment : undefined}
                  loadAttachmentPreview={workspace ? loadPreviewForWorkspace : undefined}
                  onNewSession={() => startNewSession()}
                  onOpenSettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "model" })
                  }
                  skills={composerSkills}
                  connectors={composerConnectors}
                  onManageSkills={openSkillsPage}
                  onUploadSkill={() => void uploadSkillFromComposer()}
                  onManageConnectors={openConnectorsPage}
                  onApprove={approve}
                  onDecidePlan={decidePlan}
                  onDecideQuestions={decideQuestions}
                  onDecideModeSwitch={decideModeSwitch}
                  onOpenDiff={openDiff}
                  onOpenFile={openFile}
                  onOpenRun={openRunById}
                  onOpenSubagentRun={openSubagentRun}
                  onCloseSubagentRun={closeSubagentRun}
                  onRestoreCheckpoint={restoreCheckpoint}
                  onViewCompactionArchive={(compactionId) => {
                    dispatch({ type: "chat", action: { type: "compactionArchiveRequested", compactionId } });
                    post({ type: "requestCompactionArchive", compactionId });
                  }}
                  onCompactionArchiveClosed={() =>
                    dispatch({ type: "chat", action: { type: "compactionArchiveClosed" } })
                  }
                  onRestartDaemon={() => post({ type: "restartDaemon" })}
                  onReconnect={() => post({ type: "reconnect" })}
                  onCancel={(runId) => post({ type: "cancelRun", runId })}
                  onCancelTool={cancelTool}
                  onCloseHistory={() => setHistoryOpen(false)}
                  onRefreshHistory={() => post({ type: "requestHistory" })}
                  onReplay={(runId) => {
                    post({ type: "replayRun", runId });
                  }}
                  onContinue={(runId) => {
                    post({ type: "continueFrom", runId });
                    setHistoryOpen(false);
                  }}
                  onResumeBudget={resumeBudget}
                  onToggleCheckpoints={(runId, open) => {
                    if (open) {
                      dispatch({ type: "chat", action: { type: "checkpointsRequested", runId } });
                      post({ type: "requestCheckpoints", runId });
                    } else {
                      dispatch({ type: "chat", action: { type: "checkpointsCollapsed", runId } });
                    }
                  }}
                />
              ) : (
                <HomeView
                  workspace={workspace}
                  mode={state.chat.mode}
                  sandboxScope={state.chat.sandboxScope}
                  toolSurface={state.chat.toolSurface}
                  modelId={state.chat.modelId}
                  models={state.chat.config?.models ?? []}
                  editor={isSessionDraft(state.sessionView) ? EMPTY_EDITOR_CONTEXT : state.chat.editor}
                  parentRunId={state.chat.parentRunId}
                  disabled={state.chat.sending}
                  connected={state.chat.connection?.status === "connected"}
                  picking={state.filePickerOpen}
                  pickedFile={pickedFile}
                  onSend={send}
                  onModeChange={setMode}
                  onSandboxScopeChange={setSandboxScope}
                  onModelChange={setModel}
                  onPickFile={() => dispatch({ type: "filePicker", open: true })}
                  onPasteAttach={workspace ? onPasteAttach : undefined}
                  onPasteAttachError={onPasteAttachError}
                  onOpenAttachment={workspace ? openAttachment : undefined}
                  loadAttachmentPreview={workspace ? loadPreviewForWorkspace : undefined}
                  onNewSession={() => startNewSession()}
                  onOpenSettings={() =>
                    dispatch({ type: "route", route: "settings", settingsSection: "model" })
                  }
                  onPickWorkspace={() => void pickWorkspace()}
                  skills={composerSkills}
                  connectors={composerConnectors}
                  onManageSkills={openSkillsPage}
                  onUploadSkill={() => void uploadSkillFromComposer()}
                  onManageConnectors={openConnectorsPage}
                />
              )}
            </div>

            {state.panelOpen && (
              <PanelView
                tab={state.panelTab}
                docs={state.docs}
                activeDocId={state.activeDocId}
                theme={theme}
                workspaceKey={workspace?.path ?? ""}
                tabCompletion={state.settings.tabCompletion}
                onEditorContext={pushEditorContext}
                onTab={(tab) => dispatch({ type: "togglePanel", open: true, tab })}
                onClose={() => dispatch({ type: "togglePanel", open: false })}
                onActivateDoc={(id) => dispatch({ type: "activateDoc", id })}
                onCloseDoc={(id) => dispatch({ type: "closeDoc", id })}
                onOpenFile={openFile}
                onAttach={attachPath}
                onError={onPanelError}
              />
            )}
          </div>
        </main>

        {state.route !== "settings" && (
          <Launchpad route={state.route} onNavigate={(r) => dispatch({ type: "route", route: r })} />
        )}

        {state.route === "settings" && (
          <SettingsDialog
            key={state.settingsSection ?? "model"}
            initialSection={state.settingsSection ?? "model"}
            settings={state.settings}
            onSave={(s) => void saveSettings(s)}
            onClose={() => dispatch({ type: "route", route: "main" })}
            onNotify={notify}
          />
        )}

        {dismissConfirm && (
          <ConfirmDialog
            title={t("sidebar.tasks.delete")}
            danger
            busy={dismissBusy}
            onConfirm={() => void executeDismissRun()}
            onClose={() => {
              if (!dismissBusy) setDismissConfirm(null);
            }}
          />
        )}
        {state.filePickerOpen && <FilePicker onPick={applyPick} onClose={() => dispatch({ type: "filePicker", open: false })} />}
        {state.paletteOpen && (
          <CommandPalette
            commands={commands}
            workspaces={state.workspace?.recent ?? []}
            runs={sidebarRuns}
            onOpenWorkspace={(p) => void openWorkspace(p)}
            onOpenRun={(run) => void openRun(run)}
            onClose={() => dispatch({ type: "palette", open: false })}
          />
        )}
        {inlineEditOpen && (
          <InlineEditDialog
            onClose={() => setInlineEditOpen(false)}
            onSubmit={(instruction) => {
              setInlineEditOpen(false);
              post({ type: "inlineEdit", instruction });
            }}
          />
        )}
        {state.toast && (
          <div className={`nd-toast ${state.toast.level === "error" ? "error" : ""}`} role="status">
            {state.toast.message}
          </div>
        )}
      </div>
      </UiStyleProvider>
      </MarkdownRendererProvider>
      </WebviewI18nProvider>
    </I18nContext.Provider>
  );
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
