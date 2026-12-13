// Chat session orchestration for the desktop app: CreateRun → StreamRun →
// approvals → next turn. This is the VS Code `SessionController` with the editor
// host replaced by desktop equivalents:
//
//   vscode.Memento              → StateStore per-workspace session memory
//   vscode.window notifications → Electron Notification (only when unfocused)
//   vscode.diff / openTextDocument → `openDiff` / `openFile` desktop events (Monaco panel)
//   active editor / selection   → `EditorContext` pushed by the Monaco panel
//
// The conversation state and the message protocol are the upstream ones, so the
// upstream reducer and React components render it unchanged.

import { checkpointFileBase } from "@laji/client-core/daemon/checkpoint";
import { clipboard, dialog, shell } from "electron";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { DaemonClient, RunStream } from "@laji/client-core/daemon/client";
import {
  describeError,
  friendlyStreamErrorMessage,
  isOversizedStreamMessageError,
  isStreamResumeRetryable,
} from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { buildSessionShareSnapshot, renderShareHtml, sessionShareFilename } from "@laji/client-core/shared/export";
import { summarizeArgs, toolShortName, toolTargetPath } from "@laji/client-core/shared/args";
import { computeProposedContent, splitUnifiedDiff } from "@laji/client-core/shared/diff";
import { isTerminalStatus, normalizeRunEvent, runStatusFromProto } from "@laji/client-core/shared/events";
import type { FileChange, RunEvent, RunStatus } from "@laji/client-core/shared/events";
import { toolCancelModeToProto } from "@laji/client-core/shared/messages";
import type {
  ApprovalChoice,
  HostToWebview,
  ModeSwitchChoice,
  PlanChoice,
  SendOptions,
  ToolCancelMode,
  WebviewToHost,
} from "@laji/client-core/shared/messages";
import type {
  ApprovalInfo,
  CheckpointEntry,
  ConnectionState,
  ConversationState,
  DecisionSource,
  EditorContext,
  HistoryRun,
  ModelOption,
  PanelConfig,
  PlanDecision,
  RunMeta,
  RunView,
  UiMode,
} from "@laji/client-core/shared/model";
import { DAEMON_DEFAULT_MODEL_ID, EMPTY_CONVERSATION, EMPTY_EDITOR_CONTEXT } from "@laji/client-core/shared/model";
import { uiModeFromSwitchTarget } from "@laji/client-core/shared/ui-mode";
import { findModelOption, mergeModelOptions, enrichModelOption, modelSpecForCreateRun } from "@laji/client-core/shared/models";
import type { ModelSettings } from "@laji/client-core/shared/models";
import {
  buildContextHintsPathsForWire,
  mergeRunDisplayAttachmentPaths,
  parsePrompt,
  toSelectionHint,
  explicitPathsForWire,
} from "@laji/client-core/shared/prompt";
import type { ApprovalModeProto, CheckpointSummaryProto, CreateRunRequestProto, DaemonModelCatalog, RunEventProto, RunSummaryProto, SelectionProto } from "@laji/client-core/shared/protocol";
import {
  activeRun,
  conversationUsage,
  normalizeConversationState,
  parallelBatchStillLive,
  parallelMultitaskParentId,
  pendingApprovals,
  pendingPlans,
  reduceConversation,
  resolveSubagentChildRunId,
  seedSubagentOverlayConversation,
  subagentTaskFromParent,
  syncOverlayRunStatus,
} from "@laji/client-core/shared/reducer";
import { subtaskModalPrompt } from "@laji/client-core/shared/subagent-display";
import { isSubagentKind, modeFromProto, modelLabelFromProto } from "@laji/client-core/shared/summary";

import type { DesktopEvent } from "../shared/desktop-messages";
import { collectSessionChain, resolveSessionRoot, sameWorkspace, toRunListEntry, workspaceKey } from "../shared/run-list";
import { SIDEBAR_DRAFT_RUN_ID_PREFIX } from "../shared/run-list";
import { EMPTY_SESSION_VIEW, type SessionView } from "../shared/session-view";
import type { WorkspaceSession } from "../shared/state";
import { workspaceName } from "../shared/state";
import {
  getWorkbenchDemoReplay,
  isWorkbenchDemoRunId,
} from "../shared/workbench-demo";
import { isWorkbenchDemoEnabled } from "./workbench-demo-seed";
import type { UsageEntry } from "../shared/usage";
import { gitHeadFileText, gitStatusShort, isGitRepo } from "./git-diff";
import { resolveReadablePath } from "./files";
import { ORPHAN_EVENTS_PER_RUN, detectSeqGap, runLastSeq } from "./session-projection";
import type { TimelineCacheStore } from "./timeline/timeline-cache";
import { TimelineController } from "./timeline/timeline-controller";
import { runMetaFromSummary } from "./timeline/session-loader";

export interface SessionDaemon {
  readonly connection: ConnectionState;
  ensureClient(): Promise<DaemonClient>;
  reconnect(): Promise<boolean>;
  restart(): Promise<void>;
}

export interface SessionMemory {
  session(workspace: string): WorkspaceSession | null;
  setSession(workspace: string, patch: Partial<WorkspaceSession>): void;
}

export interface SessionHost {
  post(msg: HostToWebview): void;
  pushDesktop(ev: DesktopEvent): void;
  /** Native notification; implementations decide whether the window focus makes it redundant. */
  notify(title: string, body: string): void;
  confirm(message: string, okLabel: string): Promise<boolean>;
  /** Current file content for diff bases; null when unreadable. */
  readWorkspaceFile(root: string, rel: string): Promise<string | null>;
  /** Fuzzy workspace file search for the inline `@` mention picker. */
  searchWorkspaceFiles(query: string, limit: number): Promise<string[]>;
  /** `RunMetrics` arrived for a run: feed the local usage ledger (main/usage-store.ts). */
  recordUsage(entry: UsageEntry): void;
}

export interface SessionSettings {
  model: ModelSettings;
  defaultMode: UiMode;
  historyLimit: number;
  /** Extra per-run diagnostic log lines (tokens, cost, duration); nothing leaves the machine. */
  telemetry: boolean;
  /** BCP 47 UI locale; forwarded to daemon for reply-language selection. */
  locale: string;
}

/**
 * Cap for a checkpoint diff base, matching the panel's own file read limit
 * (`files.ts` FILE_READ_MAX_BYTES): both sides of the diff are held in the
 * renderer, so a larger base would only be partially comparable anyway.
 */
const DIFF_BASE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * How many times a run's stream is re-established (seq gap or dropped connection) before the
 * controller stops retrying. Bounds reconnect loops when the daemon keeps replaying the same hole.
 */
const MAX_STREAM_RESUME_ATTEMPTS = 3;

/**
 * Backoff before the single automatic resume attempted after an oversized stream frame. One hit is
 * usually transient (the offending frame was a one-off large tool result); the daemon-side spill
 * changes keep subsequent frames small, so a retry from `lastSeq` normally succeeds.
 */
const OVERSIZED_RESUME_DELAY_MS = 1500;

const MODE_TO_PROTO: Record<UiMode, ApprovalModeProto> = {
  ask: "APPROVAL_MODE_ASK",
  auto: "APPROVAL_MODE_AUTO",
  readonly: "APPROVAL_MODE_READ_ONLY",
  plan: "APPROVAL_MODE_PLAN",
  debug: "APPROVAL_MODE_DEBUG",
};

export class DesktopSessionController {
  /**
   * Timeline state (which session is focused, its rows, disk cache, frame posting) lives in
   * `TimelineController`. This class keeps run execution, approvals, checkpoints and diffs, and
   * reads or mutates timelines only through `this.timeline`.
   */
  private readonly timeline: TimelineController;
  private workspaceRoot: string | null = null;
  private workspaceName = "";
  private mode: UiMode;
  /** Composer mode before an in-run switch to Plan; restored when the plan is rejected. */
  private modeBeforePlan: UiMode | null = null;
  private modelId: string;
  /** Live StreamRun handles keyed by run id (multitask may stream several runs). */
  private readonly runStreams = new Map<string, RunStream>();
  /** Per-run reconnect/resume attempts after a stream error (cleared on clean end). */
  private readonly streamResumeAttempts = new Map<string, number>();
  /** Runs where the user chose "allow all": later approvals are auto-approved. */
  private readonly autoAllow = new Set<string>();
  /**
   * Sub-agent streams opened only to surface their approvals (a child run in Ask
   * mode blocks in AWAITING_APPROVAL like any run). Keyed by child run id.
   */
  private readonly subagentStreams = new Map<string, RunStream>();
  /** Modal overlay for a delegated child run; parent timeline stays visible underneath. */
  private subagentOverlay: { runId: string; conversation: ConversationState; stream: RunStream | null } | null = null;
  /** Bumps on each openSubagentRun; stale async work must not post overlay state. */
  private subagentOpenToken = 0;
  /** Continuation run announced by `PlanResolved`, keyed by session root. */
  private readonly pendingContinuations = new Map<string, { planRunId: string; runId: string }>();
  /**
   * Events received before their run existed on any timeline. `reduceConversation`
   * ignores events for unknown runs, so they are held here and replayed by
   * `flushOrphanRunEvents` once the run is registered; discarding them instead
   * is what loses sub-agent and continuation output.
   */
  private readonly orphanRunEvents = new Map<string, RunEvent[]>();
  /** Runs currently being materialized by `adoptOrphanRun` (one in-flight GetRun each). */
  private readonly adoptingRuns = new Set<string>();
  /** Set by restoreAfterRendererLoad; cleared after `ready` reattaches in-flight sessions. */
  private rendererReloadPending = false;
  private editor: EditorContext = EMPTY_EDITOR_CONTEXT;
  private disposed = false;
  private modelCatalog: DaemonModelCatalog | null = null;
  private readonly activeListeners = new Set<(active: boolean) => void>();
  /** Deferred file diff open — pushed after run completes so the chat pane is not displaced mid-run. */
  private pendingAutoDiff: { runId: string; checkpointId: string; files: FileChange[] } | null = null;
  /** Runs that must StreamRun(after_seq=0) after orphan overflow or seq gap. */
  /**
   * Runs whose stream this controller restarted from a held buffer, so an `onEnd` racing the
   * restart does not look like a clean finish. Cleared once the new stream reports end.
   */
  private readonly runStreamsRestarted = new Set<string>();

  constructor(
    private readonly daemon: SessionDaemon,
    private readonly memory: SessionMemory,
    private readonly host: SessionHost,
    private readonly log: Logger,
    private settings: SessionSettings,
    timelineCache: TimelineCacheStore | null = null,
  ) {
    this.mode = settings.defaultMode;
    this.modelId = this.resolveModelId(null);
    this.timeline = new TimelineController({
      host: { post: (msg) => this.host.post(msg) },
      log,
      ensureClient: () => this.daemon.ensureClient(),
      defaults: () => ({ mode: this.mode, modelId: this.modelId }),
      historyLimit: () => this.settings.historyLimit,
      cache: timelineCache,
    });
  }

  // ---------------------------------------------------------------------
  // Timeline delegation
  //
  // Reads of the focused session stay spelled `this.conversation` /
  // `this.activeSessionRootRunId` across this class; the state itself lives in the
  // timeline controller, so there is exactly one writer per value.
  // ---------------------------------------------------------------------

  private get conversation(): ConversationState {
    return this.timeline.conversation;
  }

  private set conversation(next: ConversationState) {
    this.timeline.setFocusedConversation(next);
  }

  private get activeSessionRootRunId(): string | null {
    return this.timeline.focusedSessionRoot;
  }

  private get parentRunId(): string | null {
    return this.timeline.parentRunId;
  }

  private set parentRunId(next: string | null) {
    this.timeline.parentRunId = next;
  }

  private get sessionView(): SessionView {
    return this.timeline.view;
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  onActiveChange(listener: (active: boolean) => void): () => void {
    this.activeListeners.add(listener);
    return () => {
      this.activeListeners.delete(listener);
    };
  }

  get isRunActive(): boolean {
    return activeRun(this.conversation) !== null;
  }

  /** True when any retained session (background tasks included) still has a live run. */
  private anyActiveRun(): boolean {
    return this.timeline.anyActiveRun();
  }

  get activeRunId(): string | null {
    return activeRun(this.conversation)?.runId ?? null;
  }

  get currentWorkspace(): string | null {
    return this.workspaceRoot;
  }

  get currentMode(): UiMode {
    return this.mode;
  }

  updateSettings(settings: SessionSettings): void {
    const prev = this.settings.model;
    this.settings = settings;
    const modelChanged =
      prev.provider !== settings.model.provider ||
      prev.modelId !== settings.model.modelId ||
      prev.baseUrl !== settings.model.baseUrl;
    this.modelId = modelChanged ? mergeModelOptions(settings.model, this.modelCatalog).defaultId : this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
  }

  /**
   * Switch the window to another workspace. Background runs keep streaming; the
   * visible chat switches to a fresh draft for the new workspace.
   */
  setWorkspace(root: string | null, name: string): boolean {
    if (root !== null && this.workspaceRoot !== null && !sameWorkspace(root, this.workspaceRoot) && this.anyActiveRun()) {
      return false;
    }
    const sameRoot = root !== null && this.workspaceRoot !== null && sameWorkspace(root, this.workspaceRoot);
    if (sameRoot) {
      this.workspaceName = name;
      this.post({ type: "config", config: this.panelConfig() });
      this.restoreSelectedOrDraft(root);
      return true;
    }

    this.workspaceRoot = root;
    this.workspaceName = name;
    const remembered = root ? this.memory.session(root) : null;
    this.mode = remembered?.mode ?? this.settings.defaultMode;
    this.modelId = this.resolveModelId(remembered?.modelId ?? null);
    this.editor = EMPTY_EDITOR_CONTEXT;
    if (root === null) {
      this.timeline.openDraft();
      this.post(this.initMessage({ resetSession: true }));
      return true;
    }

    const selectedId = remembered?.selectedSessionRootRunId?.trim() ?? "";
    if (selectedId === "") {
      this.timeline.openDraft(undefined, { parentRunId: remembered?.parentRunId ?? null, post: false });
      this.post(this.initMessage({ resetSession: true }));
      return true;
    }
    // A remembered session is restored by daemon replay; `init` carries a loading frame so the
    // pane shows the session being opened instead of flashing the home composer.
    this.timeline.openDraft(undefined, { post: false });
    this.post(this.initMessage({ resetSession: true }));
    void this.restoreSelectedSession(selectedId, root);
    return true;
  }

  /** Same-workspace re-entry: reopen the sidebar selection, or leave the draft composer alone. */
  private restoreSelectedOrDraft(root: string): void {
    const selectedId = this.memory.session(root)?.selectedSessionRootRunId?.trim() ?? "";
    if (selectedId === "") return;
    if (this.activeSessionRootRunId === selectedId && this.sessionView.phase === "ready") return;
    void this.restoreSelectedSession(selectedId, root);
  }

  /**
   * Switch workspace metadata without spawning an empty draft or posting `init`.
   * Used when opening a sidebar task: `replay` will push the real snapshot next.
   */
  switchWorkspaceForReplay(root: string, name: string): void {
    this.workspaceRoot = root;
    this.workspaceName = name;
    const remembered = this.memory.session(root);
    this.mode = remembered?.mode ?? this.settings.defaultMode;
    this.modelId = this.resolveModelId(remembered?.modelId ?? null);
    this.parentRunId = remembered?.parentRunId ?? null;
    this.editor = EMPTY_EDITOR_CONTEXT;
    this.post({ type: "config", config: this.panelConfig() });
  }

  /**
   * Renderer (re)loaded while the main process still holds its sessions. Nothing is rebuilt
   * here: the session registry survived the reload, so `ready` posts one `init` carrying the
   * focused session's frame. Posting from here as well caused reload flash storms.
   */
  restoreAfterRendererLoad(root: string, name: string): void {
    if (this.workspaceRoot && sameWorkspace(this.workspaceRoot, root)) {
      this.workspaceName = name;
      this.rendererReloadPending = true;
      return;
    }
    this.setWorkspace(root, name);
  }

  /** Sidebar task open: switch workspace when needed, then replay without blanking the UI. */
  async openRunFromSidebar(runId: string, workspaceRoot: string, workspaceLabel: string): Promise<void> {
    const switching = this.workspaceRoot === null || !sameWorkspace(this.workspaceRoot, workspaceRoot);
    if (switching) {
      this.switchWorkspaceForReplay(workspaceRoot, workspaceLabel);
    }
    await this.replay(runId);
  }

  /** Sidebar delete: cancel live runs, purge daemon records, and drop local session cache. */
  async purgeSidebarSession(workspaceRoot: string, sessionRootRunId: string): Promise<string[]> {
    const client = await this.daemon.ensureClient();
    const deleted = await client.deleteSession(workspaceRoot, sessionRootRunId);
    this.dropSessionLocalState(workspaceRoot, sessionRootRunId, deleted);
    return deleted;
  }

  private dropSessionLocalState(workspaceRoot: string, sessionRootRunId: string, runIds: readonly string[]): void {
    const ids = new Set(runIds);
    for (const runId of ids) {
      this.runStreams.get(runId)?.cancel();
      this.runStreams.delete(runId);
      this.orphanRunEvents.delete(runId);
      this.autoAllow.delete(runId);
      this.adoptingRuns.delete(runId);
    }
    this.pendingContinuations.delete(sessionRootRunId);
    const wasFocused = this.activeSessionRootRunId === sessionRootRunId;
    this.timeline.deleteSession(sessionRootRunId, workspaceRoot);
    if (this.rememberedSelectedRoot() === sessionRootRunId) {
      this.remember({ selectedSessionRootRunId: null, parentRunId: null });
    }
    if (wasFocused) {
      this.timeline.openDraft();
      this.fireActive(this.isRunActive);
    }
  }

  setEditorContext(editor: EditorContext): void {
    const same =
      editor.path === this.editor.path &&
      editor.languageId === this.editor.languageId &&
      editor.selection?.startLine === this.editor.selection?.startLine &&
      editor.selection?.endLine === this.editor.selection?.endLine &&
      editor.selection?.text === this.editor.selection?.text;
    if (same) return;
    this.editor = editor;
    this.post({ type: "editorContext", editor });
  }

  /** Clears Monaco panel context so a fresh task composer does not inherit the last open file. */
  clearEditorContext(): void {
    if (
      this.editor.path === null &&
      this.editor.languageId === "" &&
      this.editor.selection === null
    ) {
      return;
    }
    this.editor = EMPTY_EDITOR_CONTEXT;
    this.post({ type: "editorContext", editor: this.editor });
  }

  panelConfig(): PanelConfig {
    const { options, defaultId } = mergeModelOptions(this.settings.model, this.modelCatalog);
    return {
      workspaceName: this.workspaceName,
      workspaceRoot: this.workspaceRoot,
      models: options,
      defaultMode: this.settings.defaultMode,
      defaultToolSurface: "auto",
      defaultModelId: defaultId,
    };
  }

  private async refreshModelCatalog(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      this.modelCatalog = await client.listModelProfiles();
    } catch {
      this.modelCatalog = null;
    }
  }

  initMessage(opts?: { resetSession?: boolean }): HostToWebview {
    // Frame and conversation are derived from one value so `init` cannot describe a `ready`
    // session while carrying a timeline that lacks its root turn.
    const frame = this.timeline.focusedFrame();
    const conversation = normalizeConversationState(frame.conversation);
    const msg: HostToWebview = {
      type: "init",
      config: this.panelConfig(),
      connection: this.daemon.connection,
      conversation,
      parentRunId: frame.parentRunId,
      mode: this.mode,
      modelId: this.modelId,
      editor: this.editor,
      sessionView: this.timeline.viewForInit(frame, conversation),
    };
    if (opts?.resetSession) {
      return { ...msg, resetSession: true };
    }
    return msg;
  }

  async handle(msg: WebviewToHost): Promise<void> {
    switch (msg.type) {
      case "ready": {
        await this.refreshModelCatalog();
        this.modelId = this.resolveModelId(this.modelId);
        if (this.settings.model.modelId.trim() !== "") {
          const { defaultId, options } = mergeModelOptions(this.settings.model, this.modelCatalog);
          const primary = findModelOption(options, defaultId);
          const current = findModelOption(options, this.modelId);
          if (primary && current && current.baseUrl.trim() === "" && primary.baseUrl.trim() !== "") {
            this.modelId = defaultId;
          }
        }
        this.rendererReloadPending = false;
        const selectedId = msg.selectedSessionRootRunId?.trim() ?? "";
        const selectedWs = msg.selectedSessionWorkspaceRoot?.trim() ?? "";

        // `init` goes out first so the renderer has config and connection state without waiting on
        // a daemon round-trip, but it must already name the session being opened: a draft frame
        // here is what bounced the user to the home pane before the timeline arrived.
        if (selectedId === "" || selectedWs === "") {
          // No sidebar selection: keep whatever is focused. A renderer reload does not reset main
          // process state, so a session that was open — including one with a run still streaming —
          // is still focused here and goes out with `init`. Only a cold start needs a draft.
          if (this.timeline.focusedSessionRoot === null && this.conversation.runs.length === 0) {
            this.timeline.openDraft(undefined, { post: false });
          }
          this.post(this.initMessage());
        } else {
          this.timeline.beginRestore(selectedId, selectedWs);
          this.post(this.initMessage());
          await this.restoreSelectedSession(selectedId, selectedWs);
        }
        if (this.daemon.connection.status === "connected") {
          await this.syncActiveSessionAfterReconnect();
        }
        return;
      }
      case "selectSession":
        await this.selectSession(msg.sessionRootRunId);
        return;
      case "send":
        await this.send(
          msg.text,
          msg.mode,
          msg.modelId,
          msg.options,
          msg.sessionRootRunId ?? null,
          msg.forceNewSession === true,
        );
        return;
      case "beginTask":
        this.newSession();
        await this.send(msg.text, msg.mode, msg.modelId, msg.options);
        return;
      case "inlineEdit":
        await this.inlineEdit(msg.instruction);
        return;
      case "cancelRun":
        await this.cancel(msg.runId);
        return;
      case "cancelTool":
        await this.cancelTool(msg.runId, msg.callId, msg.mode);
        return;
      case "approve":
        await this.approve(msg.runId, msg.callId, msg.choice, "panel");
        return;
      case "approvePlan":
        await this.approvePlan(msg.runId, msg.callId, msg.choice, msg.editedPlan);
        return;
      case "decideModeSwitch":
        await this.decideModeSwitch(msg.runId, msg.callId, msg.choice);
        return;
      case "decideQuestions":
        await this.decideQuestions(msg.runId, msg.callId, msg.choice, msg.answer);
        return;
      case "newSession":
        this.newSession(msg.draftId);
        return;
      case "continueFrom":
        this.continueFrom(msg.runId);
        return;
      case "resumeBudget":
        await this.resumeBudget(msg.runId);
        return;
      case "requestHistory":
        await this.sendHistory();
        return;
      case "requestCheckpoints":
        await this.sendCheckpoints(msg.runId);
        return;
      case "requestCompactionArchive":
        await this.sendCompactionArchive(msg.compactionId);
        return;
      case "replayRun":
        await this.replay(msg.runId);
        return;
      case "openSubagentRun":
        await this.openSubagentRun(msg.runId);
        return;
      case "closeSubagentRun":
        this.closeSubagentOverlay();
        return;
      case "openDiff":
        await this.openDiff(msg.toolName, msg.argumentsJson, msg.preview);
        return;
      case "openFile":
        await this.openFile(msg.path, msg.line, msg.endLine);
        return;
      case "restoreCheckpoint":
        await this.restoreCheckpoint(msg.runId, msg.checkpointId);
        return;
      case "restartDaemon":
        await this.restartDaemon();
        return;
      case "reconnect":
        await this.reconnectRequested();
        return;
      case "setMode":
        this.setMode(msg.mode);
        return;
      case "setModel":
        this.setModel(msg.modelId);
        return;
      case "openSettings":
        this.host.pushDesktop({ type: "command", command: "settings" });
        return;
      case "pickFile":
        // The desktop renderer runs its own file search popover; a stray request gets a null answer.
        this.post({ type: "filePicked", path: null });
        return;
      case "searchFiles":
        await this.searchFiles(msg.requestId, msg.query, msg.limit);
        return;
      case "shareSession":
        await this.shareSession();
        return;
      case "reconcileSession":
        await this.reconcileCurrentSessionFromDaemon();
        return;
      case "log":
        this.log[msg.level === "warn" ? "warn" : msg.level === "error" ? "error" : "info"](`[renderer] ${msg.message}`);
        return;
    }
  }

  setMode(mode: UiMode): void {
    this.mode = mode;
    this.remember({ mode });
  }

  private finishPlanComposerMode(approved: boolean): void {
    if (approved) {
      this.modeBeforePlan = null;
      this.setMode("auto");
      this.post({ type: "modeChanged", mode: "auto" });
      return;
    }
    const restore = this.modeBeforePlan ?? "auto";
    this.modeBeforePlan = null;
    this.setMode(restore);
    this.post({ type: "modeChanged", mode: restore });
  }

  // ---------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------

  async send(
    rawText: string,
    mode: UiMode,
    modelId: string,
    options: SendOptions,
    /** Session the composer was showing; see the `send` message in `messages.ts`. */
    composedInSessionRootRunId: string | null = null,
    /** Desktop sidebar draft — always a fresh session root, never a parallel branch. */
    forceNewSession = false,
  ): Promise<void> {
    // Resolve the session first: everything below reads `conversation` /
    // `activeSessionRootRunId`, which still describe the previous task while a sidebar
    // switch is loading.
    await this.settleSessionLoad();
    if (forceNewSession && this.sessionView.phase !== "draft") {
      this.newSession();
    }
    // File the turn where the user typed it. `composedInSessionRootRunId` is what the composer
    // was showing; on a draft row the sidebar selection is the thread to continue. Resolving it
    // before reading `parentRunIdForCreate` is what keeps a follow-up from starting a new
    // session root (which is how duplicate sidebar rows for one prompt appeared).
    if (!forceNewSession) {
      const target =
        composedInSessionRootRunId ??
        (this.sessionView.phase === "draft" ? this.rememberedSelectedRoot() : null);
      if (target !== null && target !== this.activeSessionRootRunId) {
        await this.alignSessionForSend(target);
      }
    }
    // The renderer derives `parallel` from the timeline it was rendering, which a
    // session switch invalidates. Branch only when this session really has a run
    // to branch from, so a follow-up cannot join the batch the user navigated
    // away from.
    const parallel = !forceNewSession && options.parallel === true && this.isRunActive;
    if (this.isRunActive && !parallel) {
      this.notice("error", "a run is still in progress; queue the message or start multitasking");
      return;
    }
    const root = this.workspaceRoot;
    if (!root) {
      this.notice("error", "select a workspace first: the agent needs a workspace root");
      return;
    }
    this.setMode(mode);
    this.setModel(modelId);
    const model = enrichModelOption(this.selectedModel(), this.settings.model);

    const parsed = parsePrompt(rawText);
    const editor = this.editor;
    const explicitPaths = explicitPathsForWire(parsed);
    const hasSkills = (options.skills?.length ?? 0) > 0;
    const hasConnectors = (options.connectors?.length ?? 0) > 0;
    if (options.attachActiveFile && editor.path && !explicitPaths.includes(editor.path)) {
      explicitPaths.push(editor.path);
    }
    const { explicit_paths, media } = buildContextHintsPathsForWire(explicitPaths, options.mediaPaths ?? []);
    const hasMedia = media.length > 0;
    const hasAttach =
      explicit_paths.length > 0 ||
      hasMedia ||
      (options.attachSelection && editor.path !== null && editor.selection !== null);
    if (parsed.text.trim() === "" && !hasAttach && !hasSkills && !hasConnectors) {
      this.notice("error", "prompt is empty");
      return;
    }
    const selections: SelectionProto[] = [];
    let selectionMeta: RunMeta["selection"] = null;
    if (options.attachSelection && editor.path && editor.selection) {
      selections.push(toSelectionHint(editor.path, editor.selection));
      selectionMeta = { path: editor.path, startLine: editor.selection.startLine, endLine: editor.selection.endLine };
    }

    const parentRunId = forceNewSession
      ? null
      : parallel
        ? parallelMultitaskParentId(this.conversation, this.parentRunIdForCreate())
        : this.parentRunIdForCreate();
    const req: CreateRunRequestProto = {
      workspace_root: root,
      user_prompt: parsed.text,
      mode: options.runMode ?? "RUN_MODE_AGENT",
      hints: {
        open_files: editor.path ? [editor.path] : [],
        explicit_paths,
        media: media.length > 0 ? media : undefined,
        selections,
        diagnostics: [],
        terminals: [],
        ui_locale: this.settings.locale,
      },
      // Zero values let the daemon apply its `normalize_budget` defaults.
      budget: { max_tool_calls: 0, max_output_tokens: 0, max_wall_seconds: 0 },
      model: modelSpecForCreateRun(model.id, model),
      parent_run_id: parentRunId ?? "",
      approval_mode: MODE_TO_PROTO[mode],
      mcp_servers: options.connectors?.length ? options.connectors : undefined,
    };

    this.post({ type: "sending", active: true });
    let client: DaemonClient;
    let runId: string;
    try {
      client = await this.daemon.ensureClient();
      const res = await client.createRun(req);
      runId = res.run_id;
    } catch (e) {
      this.post({ type: "sending", active: false });
      const text = describeError(e);
      this.log.error(`CreateRun failed: ${text}`);
      this.notice("error", text);
      return;
    }
    this.post({ type: "sending", active: false });

    const meta: RunMeta = {
      runId,
      prompt: parsed.text,
      parentRunId,
      mode,
      modelId: model.id,
      explicitPaths: mergeRunDisplayAttachmentPaths(explicit_paths, media.map((m) => m.path)),
      openFilesCount: editor.path ? 1 : 0,
      selection: selectionMeta,
      createdAtMs: Date.now(),
      replay: false,
      parallel,
    };
    const fromDraft = this.sessionView.phase === "draft";
    const entry = this.timeline.commitCreatedRun(runId, root, { type: "runCreated", run: meta });
    this.flushOrphanRunEvents(runId);
    this.remember({ selectedSessionRootRunId: entry.sessionRootRunId });
    if (fromDraft) {
      // The draft just became a session: push the whole frame so the pane switches from the
      // home composer to the chat timeline in one atomic update.
      this.timeline.postFocused();
    } else {
      this.post({ type: "runCreated", run: meta });
    }
    this.log.info(
      `run ${runId} created (mode=${mode}, model=${model.id || "daemon default"}, parent=${parentRunId ?? "-"}, files=${explicit_paths.length}, media=${media.length}, selection=${selectionMeta ? "yes" : "no"})`,
    );
    this.startStream(client, runId, 0);
  }

  /**
   * Focus the session a send belongs to. A session already materialized in this process is
   * focused immediately; otherwise it is replayed from the daemon so `parent_run_id` is correct.
   * Returns false when the session cannot be resolved and the caller should use the focused one.
   */
  private async alignSessionForSend(sessionRootRunId: string): Promise<boolean> {
    const root = this.workspaceRoot;
    if (!root) return false;
    try {
      await this.timeline.activate(sessionRootRunId, root, {
        onLoaded: async (entry, streamRunIds, client) => {
          for (const runId of streamRunIds) this.startStream(client, runId, 0);
          this.remember({ parentRunId: entry.parentRunId, selectedSessionRootRunId: entry.sessionRootRunId });
          await Promise.resolve();
        },
      });
    } catch (e) {
      this.log.warn(`send: could not open session ${sessionRootRunId}: ${describeError(e)}`);
      return false;
    }
    return this.activeSessionRootRunId === sessionRootRunId;
  }

  /** Cmd+K style inline edit: attach selection and run with RUN_MODE_INLINE. */
  async inlineEdit(instruction: string): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) {
      this.notice("error", "select a workspace first: the agent needs a workspace root");
      return;
    }
    const editor = this.editor;
    if (!editor.path || !editor.selection) {
      this.notice("error", "select code in the editor first");
      return;
    }
    const prompt =
      `Apply an inline edit to the attached selection only. ` +
      `Change nothing outside the selection unless required for the edit to compile. ` +
      `Instruction: ${instruction.trim()}`;
    await this.send(prompt, "ask", this.modelId, {
      attachActiveFile: true,
      attachSelection: true,
      parallel: false,
      runMode: "RUN_MODE_INLINE",
    });
  }

  private startStream(client: DaemonClient, runId: string, afterSeq: number): void {
    this.runStreams.get(runId)?.cancel();
    const stream = client.streamRun(runId, afterSeq, {
      onEvent: (raw) => this.onRunEvent(runId, raw),
      onEnd: () => {
        this.runStreamsRestarted.delete(runId);
        void this.onStreamEnded(runId, null);
      },
      onError: (err) => void this.onStreamEnded(runId, describeError(err)),
    });
    this.runStreams.set(runId, stream);
    this.fireActive(this.isRunActive);
  }

  private cancelAllRunStreams(): void {
    for (const s of this.runStreams.values()) s.cancel();
    this.runStreams.clear();
  }

  private onRunEvent(runId: string, raw: RunEventProto): void {
    const ev = normalizeRunEvent(raw);
    if (!ev) {
      this.log.warn(`run ${runId}: event ${raw.event_seq} carries no payload member known to this build; skipped`);
      return;
    }
    const sessionKey = this.timeline.sessionRootForRun(runId);
    if (!this.sessionHasRun(sessionKey, runId)) {
      // The stream can outrun `runCreated` (plan continuation, sub-agent). `reduceConversation`
      // ignores events for unknown runs, so applying now would silently drop timeline rows;
      // hold them until the run is registered on a session.
      this.bufferOrphanRunEvent(runId, ev);
      return;
    }
    const { conversation: convForGap } = this.conversationForRun(runId);
    const runView = normalizeConversationState(convForGap).runs.find((r) => r.runId === runId);
    if (runView && runView.lastSeq > 0 && detectSeqGap(runView.lastSeq, ev.seq)) {
      // A gap usually means events were dropped by the broadcast bus under load, not that the
      // timeline is corrupt. Resume from `lastSeq` (never 0) so the daemon replays only the hole.
      // Count attempts like `onStreamEnded` does: without it a persistent gap reconnects forever.
      const gapAttempts = this.streamResumeAttempts.get(runId) ?? 0;
      if (gapAttempts >= MAX_STREAM_RESUME_ATTEMPTS) {
        this.log.warn(
          `run ${runId}: seq gap persists after ${gapAttempts} resumes (last=${runView.lastSeq} got=${ev.seq}); accepting event`,
        );
      } else {
        this.streamResumeAttempts.set(runId, gapAttempts + 1);
        this.log.warn(
          `run ${runId}: seq gap last=${runView.lastSeq} got=${ev.seq}; reconnecting stream (attempt ${gapAttempts + 1})`,
        );
        void this.reconnectRunStream(runId, runView.lastSeq);
        return;
      }
    }
    let focused = false;
    try {
      focused = this.timeline.applyRunAction(runId, { type: "runEvent", runId, event: ev })?.focused ?? false;
    } catch (e) {
      this.log.error(`run ${runId}: apply run event failed: ${describeError(e)}`);
      return;
    }
    if (focused) {
      this.post({ type: "runEvent", runId, event: ev });
    }
    this.applyRunEventSideEffects(runId, ev, sessionKey);
  }

  /**
   * Non-timeline reactions to a run event (approvals, continuations, usage,
   * logging). Split out so buffered events replay with identical side effects.
   */
  private applyRunEventSideEffects(runId: string, ev: RunEvent, sessionKey: string | null): void {
    const visible = sessionKey !== null && sessionKey === this.activeSessionRootRunId;

    switch (ev.kind) {
      case "approval":
        void this.onApprovalRequested(runId, ev.callId);
        break;
      case "modeSwitchRequested":
        break;
      case "planProposed":
        this.notifyPlan(runId);
        break;
      case "planResolved":
        if (ev.approved && ev.continuationRunId !== "") {
          const sk = sessionKey ?? this.activeSessionRootRunId;
          if (sk) this.pendingContinuations.set(sk, { planRunId: runId, runId: ev.continuationRunId });
          this.log.info(`run ${runId}: plan ${ev.edited ? "edited and " : ""}approved; continuation run ${ev.continuationRunId}`);
          this.maybeFollowPlanContinuation(sk, runId, ev.continuationRunId);
        } else if (ev.approved) {
          this.finishPlanComposerMode(true);
          this.log.info(`run ${runId}: plan ${ev.edited ? "edited and " : ""}approved; continuing in same run`);
        } else {
          this.finishPlanComposerMode(false);
          this.log.info(`run ${runId}: plan rejected`);
        }
        break;
      case "modeSwitchResolved":
        if (ev.approved) {
          const nextMode = uiModeFromSwitchTarget(ev.targetMode);
          if (nextMode === "plan") {
            this.modeBeforePlan = this.mode;
          }
          this.setMode(nextMode);
          this.post({ type: "modeChanged", mode: nextMode });
          if (ev.continuationRunId !== "") {
            const sk = sessionKey ?? this.activeSessionRootRunId;
            if (sk) this.pendingContinuations.set(sk, { planRunId: runId, runId: ev.continuationRunId });
            this.log.info(`run ${runId}: mode switch to ${ev.targetMode}; legacy continuation ${ev.continuationRunId}`);
          } else {
            this.log.info(`run ${runId}: mode switch to ${ev.targetMode}`);
          }
        } else {
          this.log.info(`run ${runId}: mode switch rejected`);
        }
        break;
      case "subagentStarted":
        this.watchSubagent(runId, ev.childRunId);
        break;
      case "subagentFinished":
        this.subagentStreams.get(ev.childRunId)?.cancel();
        this.subagentStreams.delete(ev.childRunId);
        break;
      case "status":
        if (isTerminalStatus(ev.status)) {
          try {
            this.finishRun(runId);
          } catch (e) {
            this.log.error(`run ${runId}: finishRun failed: ${describeError(e)}`);
          }
        }
        break;
      case "metrics": {
        const { conversation: conv } = this.conversationForRun(runId);
        const run = conv.runs.find((r) => r.runId === runId);
        // Model label as the run header shows it: the option id, else the gateway profile, else the daemon default.
        const model = run?.modelId && run.modelId !== "" ? run.modelId : ev.profile !== "" ? `profile:${ev.profile}` : "";
        this.host.recordUsage({
          runId,
          workspaceRoot: this.workspaceRoot ?? "",
          model,
          tsMs: ev.timestampMs || Date.now(),
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cacheReadTokens: ev.cacheReadTokens,
          costUsdMicros: ev.costUsdMicros,
          modelCalls: ev.modelCalls,
        });
        if (this.settings.telemetry) {
          this.log.info(
            `run ${runId} metrics: in=${ev.inputTokens} out=${ev.outputTokens} cache=${ev.cacheReadTokens} cost_usd_micros=${ev.costUsdMicros} tools=${ev.toolCalls} wall_ms=${ev.wallMs} model=${model || "daemon default"}`,
          );
        }
        break;
      }
      case "modelFallback":
        this.log.warn(`run ${runId}: model fallback ${ev.fromModel || ev.fromProfile} → ${ev.toModel || ev.toProfile} (${ev.reason})`);
        break;
      case "mcpConnectorExcluded":
        this.log.warn(
          `run ${runId}: excluded tool ${ev.toolName}${ev.server !== "" ? ` (connector ${ev.server})` : ""}: ${ev.reason}`,
        );
        break;
      case "error":
        this.log.warn(`run ${runId}: ${ev.code}: ${ev.message}`);
        break;
      case "checkpointRestored":
        this.log.info(`run ${runId}: checkpoint ${ev.checkpointId} was restored (undo ${ev.undoCheckpointId})`);
        break;
      case "filesChanged":
        if (visible && ev.isSummary && ev.files.length > 0) {
          this.pendingAutoDiff = { runId, checkpointId: ev.checkpointId, files: ev.files };
        }
        break;
      case "unknown":
        this.log.info(`run ${runId}: event ${ev.seq} has payload '${ev.payloadName}' (rendered as a generic card)`);
        break;
      default:
        break;
    }
  }

  /** True when `sessionKey` names a session whose timeline already carries `runId`. */
  private sessionHasRun(sessionKey: string | null, runId: string): boolean {
    if (sessionKey === null) return false;
    const entry = this.timeline.entryForRun(runId);
    if (!entry || entry.sessionRootRunId !== sessionKey) return false;
    return normalizeConversationState(entry.conversation).runs.some((r) => r.runId === runId);
  }

  /** Session that will own `runId` once its `runCreated` lands (plan / mode-switch continuation). */
  private pendingContinuationSessionKey(runId: string): string | null {
    for (const [sessionKey, pending] of this.pendingContinuations) {
      if (pending.runId === runId) return sessionKey;
    }
    return null;
  }

  private bufferOrphanRunEvent(runId: string, ev: RunEvent): void {
    const buffered = this.orphanRunEvents.get(runId) ?? [];
    if (buffered.length >= ORPHAN_EVENTS_PER_RUN) {
      // Buffer overflow: the run never got adopted onto a timeline. Resume from the highest seq we
      // already hold instead of 0 — a full replay re-sends the entire transcript, which is what
      // pushes an oversized frame past the client's gRPC receive limit and kills the stream.
      const resumeFrom = buffered.reduce((max, e) => Math.max(max, e.seq), 0);
      this.log.warn(
        `run ${runId}: orphan buffer full (${ORPHAN_EVENTS_PER_RUN}); resuming stream from seq ${resumeFrom}`,
      );
      this.orphanRunEvents.delete(runId);
      this.runStreamsRestarted.add(runId);
      void this.daemon.ensureClient().then((client) => {
        this.startStream(client, runId, resumeFrom);
      });
      return;
    }
    buffered.push(ev);
    this.orphanRunEvents.set(runId, buffered);
    void this.adoptOrphanRun(runId);
  }

  private async reconnectRunStream(runId: string, afterSeq: number): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      this.startStream(client, runId, afterSeq);
    } catch (e) {
      this.log.warn(`run ${runId}: reconnect stream failed: ${describeError(e)}`);
    }
  }

  /**
   * Put a run whose events arrived early onto its owning timeline, so the buffer
   * can be replayed. The owner is the session holding the run's parent; without
   * one the events stay buffered until `registerRunSession` resolves it.
   */
  private async adoptOrphanRun(runId: string): Promise<void> {
    if (this.adoptingRuns.has(runId)) return;
    this.adoptingRuns.add(runId);
    try {
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(runId);
      if (!summary) return;
      const parentRunId = summary.parent_run_id || null;
      const sessionRoot =
        this.pendingContinuationSessionKey(runId) ??
        (parentRunId ? this.timeline.sessionRootForRun(parentRunId) : null);
      if (sessionRoot === null) return;
      const entry = this.timeline.get(sessionRoot);
      if (!entry) return;
      const parent = normalizeConversationState(entry.conversation).runs.find((r) => r.runId === parentRunId);
      const meta: RunMeta = {
        ...runMetaFromSummary(summary),
        modelId: parent?.modelId ?? modelLabelFromProto(summary.model),
        replay: false,
      };
      // Attach before reducing: the registry routes actions by run → session ownership.
      this.timeline.attachRun(runId, sessionRoot);
      const applied = this.timeline.applyRunAction(runId, { type: "runCreated", run: meta });
      if (applied?.focused) this.post({ type: "runCreated", run: meta });
      this.log.info(`run ${runId}: adopted into session ${sessionRoot} (parent ${parentRunId ?? "-"})`);
      this.flushOrphanRunEvents(runId);
    } catch (e) {
      this.log.warn(`run ${runId}: cannot adopt orphan run: ${describeError(e)}`);
    } finally {
      this.adoptingRuns.delete(runId);
    }
  }

  /** Replay events held while `runId` had no timeline; the reducer de-duplicates by `seq`. */
  private flushOrphanRunEvents(runId: string): void {
    const buffered = this.orphanRunEvents.get(runId);
    if (!buffered || buffered.length === 0) return;
    const sessionKey = this.timeline.sessionRootForRun(runId);
    if (!this.sessionHasRun(sessionKey, runId)) return;
    this.orphanRunEvents.delete(runId);
    for (const ev of buffered) {
      let focused = false;
      try {
        focused = this.timeline.applyRunAction(runId, { type: "runEvent", runId, event: ev })?.focused ?? false;
      } catch (e) {
        this.log.error(`run ${runId}: replay buffered event failed: ${describeError(e)}`);
        continue;
      }
      if (focused) this.post({ type: "runEvent", runId, event: ev });
      this.applyRunEventSideEffects(runId, ev, sessionKey);
    }
  }

  /**
   * Stream closed. Before a terminal status and with an error, reconnect and
   * resume from the last sequence (StreamRun replays persisted events); only when
   * that fails is the run marked failed locally.
   */
  private async onStreamEnded(runId: string, error: string | null): Promise<void> {
    try {
      await this.onStreamEndedInner(runId, error);
    } catch (e) {
      // Nothing here is recoverable at runtime: reaching this catch means an invariant broke
      // while closing out a run. Log where, or the run silently stays non-terminal.
      const where = e instanceof Error && e.stack ? `\n${e.stack}` : "";
      this.log.error(`run ${runId}: onStreamEnded failed: ${describeError(e)}${where}`);
    }
  }

  private async onStreamEndedInner(runId: string, error: string | null): Promise<void> {
    this.runStreams.delete(runId);
    const sessionKey = this.timeline.sessionRootForRun(runId);
    const conv = this.conversationForRun(runId).conversation;
    const run = conv.runs.find((r) => r.runId === runId);
    const visible =
      (sessionKey !== null && sessionKey === this.activeSessionRootRunId) ||
      (sessionKey === null && this.runInConversation(runId));
    const wasTerminal = run ? isTerminalStatus(run.status) : true;
    const resumeAttempts = this.streamResumeAttempts.get(runId) ?? 0;
    const canResume =
      error !== null &&
      run !== undefined &&
      visible &&
      !wasTerminal &&
      !this.disposed &&
      isStreamResumeRetryable(error) &&
      resumeAttempts < MAX_STREAM_RESUME_ATTEMPTS;

    if (canResume) {
      this.streamResumeAttempts.set(runId, resumeAttempts + 1);
      this.log.warn(`run ${runId}: stream error (${error}); attempting to reconnect`);
      this.notice("info", "connection to the daemon was lost; reconnecting…");
      const ok = await this.daemon.reconnect();
      if (this.disposed) return;
      if (ok && !this.runStreams.has(runId) && !isTerminalStatus(this.currentStatus(runId))) {
        try {
          const client = await this.daemon.ensureClient();
          this.notice("info", `reconnected; resuming run ${runId} from event ${run.lastSeq}`);
          this.startStream(client, runId, run.lastSeq);
          return;
        } catch (e) {
          this.log.error(`run ${runId}: resume failed: ${describeError(e)}`);
        }
      }
    } else if (error && run && visible && !wasTerminal) {
      // `isStreamEndChatError` is true for any non-empty error, so gating the notice on it made
      // this branch dead code: a non-retryable stream error (e.g. an oversized frame) killed the
      // run with no user-visible reason. Always surface the reason; the notice is deduplicated.
      this.notice("error", friendlyStreamErrorMessage(error));
    }

    this.streamResumeAttempts.delete(runId);

    this.emitRunUpdate(runId, { type: "streamEnded", runId, error });
    if (error) this.log.error(`run ${runId}: stream error: ${error}`);
    if (wasTerminal) {
      this.drainPendingContinuation(sessionKey, runId);
      return;
    }
    if (error !== null && isOversizedStreamMessageError(error)) {
      // The daemon can still be running: only this projection lost the stream because one frame
      // exceeded the gRPC receive limit. Marking the run failed here is what made the session look
      // "over". Keep it non-terminal and schedule a bounded resume from `lastSeq` (never 0), so the
      // timeline picks back up instead of dropping the run. `streamEnded` already carries the error
      // for the renderer, which shows it on the run.
      this.log.warn(`run ${runId}: oversized stream frame; scheduling resume from seq ${run?.lastSeq ?? 0}`);
      if (resumeAttempts === 0 && !this.disposed) {
        const runIdForResume = runId;
        const afterSeq = run?.lastSeq ?? 0;
        this.streamResumeAttempts.set(runIdForResume, 1);
        setTimeout(() => {
          if (this.disposed || this.runStreams.has(runIdForResume)) return;
          if (isTerminalStatus(this.currentStatus(runIdForResume))) return;
          void this.reconnectRunStream(runIdForResume, afterSeq);
        }, OVERSIZED_RESUME_DELAY_MS);
      }
      return;
    }
    this.finishRun(runId);
  }

  private currentStatus(runId: string) {
    return this.conversationForRun(runId).conversation.runs.find((r) => r.runId === runId)?.status ?? "unknown";
  }

  private finishRun(runId: string): void {
    const sessionKey = this.timeline.sessionRootForRun(runId);
    const active = sessionKey !== null && sessionKey === this.activeSessionRootRunId;
    const entry = sessionKey !== null ? this.timeline.get(sessionKey) : null;
    const conv = normalizeConversationState(entry?.conversation ?? this.conversation);
    if (!conv.runs.some((r) => r.runId === runId)) {
      if (sessionKey && this.pendingContinuations.get(sessionKey)?.planRunId === runId) {
        this.pendingContinuations.delete(sessionKey);
      }
      this.autoAllow.delete(runId);
      this.fireActive(this.isRunActive);
      return;
    }

    const visibleInActiveChat = this.runInConversation(runId);
    /** Anchor the session's next turn; the entry owns it whether or not it is on screen. */
    const setParent = (parentId: string | null, postSession: boolean) => {
      if (entry) entry.parentRunId = parentId;
      if (active || visibleInActiveChat) {
        this.remember({ parentRunId: parentId });
        if (postSession) this.post({ type: "session", parentRunId: parentId });
      }
    };

    const historyReplay =
      conv.runs.length > 0 && conv.runs.every((r) => r.replay && isTerminalStatus(r.status));
    if (historyReplay) {
      const allTerminal = conv.runs.every((r) => isTerminalStatus(r.status));
      if (allTerminal) {
        const latest = conv.runs[conv.runs.length - 1];
        setParent(latest?.runId ?? null, true);
      }
      this.autoAllow.delete(runId);
      this.fireActive(this.isRunActive);
      return;
    }
    const finished = conv.runs.find((r) => r.runId === runId);
    if (finished?.parallel === true) {
      // Follow-ups chain from the anchor turn, not a finished side branch.
      this.autoAllow.delete(runId);
      this.fireActive(this.isRunActive);
      const pendingDiffBranch = this.pendingAutoDiff;
      if (pendingDiffBranch?.runId === runId) {
        this.pendingAutoDiff = null;
        void this.autoOpenRunDiff(pendingDiffBranch.runId, pendingDiffBranch.checkpointId, pendingDiffBranch.files);
      }
      const nextBranch = sessionKey ? this.pendingContinuations.get(sessionKey) : undefined;
      if (nextBranch && nextBranch.planRunId === runId) {
        this.pendingContinuations.delete(sessionKey!);
        this.startContinuation(sessionKey, runId, nextBranch.runId);
      }
      return;
    }
    if (parallelBatchStillLive(conv, runId)) {
      this.autoAllow.delete(runId);
      this.fireActive(this.isRunActive);
      const pendingDiffEarly = this.pendingAutoDiff;
      if (pendingDiffEarly?.runId === runId) {
        this.pendingAutoDiff = null;
        void this.autoOpenRunDiff(pendingDiffEarly.runId, pendingDiffEarly.checkpointId, pendingDiffEarly.files);
      }
      const nextEarly = sessionKey ? this.pendingContinuations.get(sessionKey) : undefined;
      if (nextEarly && nextEarly.planRunId === runId) {
        this.pendingContinuations.delete(sessionKey!);
        this.startContinuation(sessionKey, runId, nextEarly.runId);
      }
      return;
    }
    setParent(runId, true);
    this.autoAllow.delete(runId);
    this.fireActive(this.isRunActive);
    const pendingDiff = this.pendingAutoDiff;
    if (pendingDiff?.runId === runId) {
      this.pendingAutoDiff = null;
      void this.autoOpenRunDiff(pendingDiff.runId, pendingDiff.checkpointId, pendingDiff.files);
    }
    const next = sessionKey ? this.pendingContinuations.get(sessionKey) : undefined;
    if (next && next.planRunId === runId) {
      this.pendingContinuations.delete(sessionKey!);
      this.startContinuation(sessionKey, runId, next.runId);
    }
  }

  /**
   * Follow a plan/mode-switch continuation on the session that owns the plan run.
   * The owner is resolved now rather than inside the async follow-up: GetRun takes
   * long enough for the user to switch tasks, and the continuation would then be
   * appended to whichever session happened to be active by then.
   */
  private startContinuation(sessionKey: string | null, planRunId: string, runId: string): void {
    const owner = sessionKey ?? this.timeline.sessionRootForRun(planRunId) ?? this.activeSessionRootRunId;
    if (owner === null) {
      this.log.warn(`continuation ${runId}: no session owns plan run ${planRunId}; not followed`);
      return;
    }
    void this.followContinuation(owner, planRunId, runId);
  }

  private maybeFollowPlanContinuation(sessionKey: string | null, planRunId: string, continuationRunId: string): void {
    const sk = sessionKey ?? this.timeline.sessionRootForRun(planRunId) ?? this.activeSessionRootRunId;
    if (sk === null) return;
    const entry = this.timeline.get(sk);
    const run = normalizeConversationState(entry?.conversation ?? this.conversation).runs.find((r) => r.runId === planRunId);
    if (run && isTerminalStatus(run.status)) {
      this.pendingContinuations.delete(sk);
      this.startContinuation(sk, planRunId, continuationRunId);
    }
  }

  private drainPendingContinuation(sessionKey: string | null, planRunId: string): void {
    if (sessionKey === null) return;
    const next = this.pendingContinuations.get(sessionKey);
    if (next && next.planRunId === planRunId) {
      this.pendingContinuations.delete(sessionKey);
      this.startContinuation(sessionKey, planRunId, next.runId);
    }
  }

  /**
   * Stream the run that executes an approved plan. It appears as a new turn parented to the plan
   * run in the session that owns it, whether or not that session is on screen.
   */
  private async followContinuation(sessionRoot: string, planRunId: string, runId: string): Promise<void> {
    let client: DaemonClient;
    let summary: RunSummaryProto | null;
    try {
      client = await this.daemon.ensureClient();
      summary = await client.getRun(runId);
    } catch (e) {
      this.log.warn(`session ${sessionRoot}: cannot follow continuation ${runId}: ${describeError(e)}`);
      return;
    }
    const entry = this.timeline.get(sessionRoot);
    if (!entry) return;
    const plan = normalizeConversationState(entry.conversation).runs.find((r) => r.runId === planRunId);
    const meta: RunMeta = {
      runId,
      prompt: summary?.user_prompt ?? "Execute the approved plan",
      parentRunId: planRunId,
      mode: modeFromProto(summary?.approval_mode),
      modelId: plan?.modelId ?? modelLabelFromProto(summary?.model),
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: Number(summary?.created_at_ms) || Date.now(),
      replay: false,
    };
    this.timeline.attachRun(runId, sessionRoot);
    const applied = this.timeline.applyRunAction(runId, { type: "runCreated", run: meta });
    if (applied?.focused) this.post({ type: "runCreated", run: meta });
    this.flushOrphanRunEvents(runId);
    this.startStream(client, runId, 0);
  }

  /**
   * Open a child run's stream for approvals only. Its other events are not
   * rendered (the parent card links to a replay); without this a sub-agent in
   * Ask mode would wait for an approval nobody sees until its budget denies it.
   */
  private watchSubagent(parentRunId: string, childRunId: string): void {
    if (this.subagentStreams.has(childRunId)) return;
    void this.daemon
      .ensureClient()
      .then((client) => {
        const stream = client.streamRun(childRunId, 0, {
          onEvent: (raw) => {
            const ev = normalizeRunEvent(raw);
            if (!ev) return;
            if (ev.kind === "approval") {
              void this.onSubagentApproval(parentRunId, childRunId, ev.callId, ev.toolName, ev.argumentsJson, ev.reason);
            } else if (ev.kind === "status" && isTerminalStatus(ev.status)) {
              this.subagentStreams.get(childRunId)?.cancel();
              this.subagentStreams.delete(childRunId);
            }
          },
          onEnd: () => this.subagentStreams.delete(childRunId),
          onError: (err) => {
            this.subagentStreams.delete(childRunId);
            this.log.warn(`sub-agent ${childRunId}: stream error: ${describeError(err)}`);
          },
        });
        this.subagentStreams.set(childRunId, stream);
      })
      .catch((e) => this.log.warn(`sub-agent ${childRunId}: cannot open stream: ${describeError(e)}`));
  }

  /** Sub-agent approvals are decided in a modal dialog: they have no card in the parent timeline. */
  private async onSubagentApproval(parentRunId: string, childRunId: string, callId: string, toolName: string, argumentsJson: string, reason: string): Promise<void> {
    if (this.overlayActive(childRunId)) return;
    let approved: boolean;
    if (this.autoAllow.has(parentRunId)) {
      approved = true;
    } else {
      const summary = summarizeArgs(toolName, argumentsJson);
      const detail = [`Sub-agent ${childRunId.slice(0, 8)}: ${toolShortName(toolName)} wants to run`, summary, reason ? `Reason: ${reason}` : ""]
        .filter((s) => s !== "")
        .join("\n");
      approved = await this.host.confirm(detail, "Allow");
    }
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(childRunId, callId, approved);
      this.log.info(`sub-agent ${childRunId} call ${callId}: ${approved ? "allowed" : "denied"}`);
    } catch (e) {
      this.notice("error", `sub-agent approval failed: ${describeError(e)}`);
    }
  }

  async cancel(runId: string): Promise<void> {
    if (this.overlayActive(runId)) {
      this.subagentOverlay!.stream?.cancel();
      this.subagentOverlay!.stream = null;
    } else {
      this.runStreams.get(runId)?.cancel();
      this.runStreams.delete(runId);
    }
    try {
      const client = await this.daemon.ensureClient();
      const status = await client.cancelRun(runId);
      const mapped = runStatusFromProto(status);
      this.log.info(`run ${runId} cancel → ${mapped}`);
      if (this.overlayActive(runId)) {
        this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
          type: "runEvent",
          runId,
          event: { kind: "status", status: mapped, seq: 0, timestampMs: Date.now() },
        });
        this.postSubagentDetail();
      } else {
        this.applyRunTerminal(runId, mapped);
      }
    } catch (e) {
      if (this.overlayActive(runId)) {
        this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
          type: "runEvent",
          runId,
          event: { kind: "status", status: "cancelled", seq: 0, timestampMs: Date.now() },
        });
        this.postSubagentDetail();
      } else {
        // Daemon 离线或 run 已不在进程内：仍要在本地终结，避免「排队」无限转圈。
        this.applyRunTerminal(runId, "cancelled");
      }
      this.notice("error", `cancel failed (marked cancelled locally): ${describeError(e)}`);
    }
  }

  /** 无活跃 StreamRun 时 CancelRun 不会推事件；用终态 status 事件同步 reducer / UI。 */
  private applyRunTerminal(runId: string, status: RunStatus): void {
    const terminal = isTerminalStatus(status) ? status : "cancelled";
    const { sessionKey, conversation: conv } = this.conversationForRun(runId);
    const run = conv.runs.find((r) => r.runId === runId);
    if (!run || isTerminalStatus(run.status)) {
      this.fireActive(this.isRunActive);
      return;
    }
    const ev: RunEvent = {
      kind: "status",
      status: terminal,
      seq: run.lastSeq + 1_000_000,
      timestampMs: Date.now(),
    };
    this.emitRunUpdate(runId, { type: "runEvent", runId, event: ev });
    this.finishRun(runId);
    this.fireActive(this.isRunActive);
  }

  /** Stop a single command / move it to the background; the run keeps going. */
  async cancelTool(runId: string, callId: string, mode: ToolCancelMode): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const accepted = await client.cancelTool(runId, callId, toolCancelModeToProto(mode));
      this.log.info(`run ${runId} call ${callId}: ${mode} → ${accepted ? "accepted" : "run not executing"}`);
    } catch (e) {
      this.notice("error", `${mode === "background" ? "run in background" : "stop command"} failed: ${describeError(e)}`);
    }
  }

  private async reconnectRequested(): Promise<void> {
    const ok = await this.daemon.reconnect();
    if (!ok) {
      this.notice("error", `daemon still unreachable: ${this.daemon.connection.detail ?? "no details"}`);
      return;
    }
    await this.refreshModelCatalog();
    this.modelId = this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
    await this.syncActiveSessionAfterReconnect();
  }

  private async restartDaemon(): Promise<void> {
    try {
      await this.daemon.restart();
      await this.refreshModelCatalog();
      this.modelId = this.resolveModelId(this.modelId);
      this.post({ type: "config", config: this.panelConfig() });
      this.post({ type: "modelSelected", modelId: this.modelId });
      this.notice("info", `daemon ${this.daemon.connection.version ?? ""} is running`);
      await this.syncActiveSessionAfterReconnect();
    } catch (e) {
      this.notice("error", describeError(e));
    }
  }

  /** After daemon reconnect/restart, sync non-terminal runs from the DB and resume streams. */
  async syncActiveSessionAfterReconnect(): Promise<void> {
    if (this.disposed) return;
    const conversation = this.conversation;
    if (normalizeConversationState(conversation).runs.length === 0) return;
    try {
      const client = await this.daemon.ensureClient();
      await this.ensureStreamsForConversation(client, conversation);
    } catch (e) {
      this.log.warn(`post-reconnect run sync failed: ${describeError(e)}`);
    }
  }

  // ---------------------------------------------------------------------
  // Model selection
  // ---------------------------------------------------------------------

  private resolveModelId(candidate: string | null): string {
    const { options, defaultId } = mergeModelOptions(this.settings.model, this.modelCatalog);
    return findModelOption(options, candidate) ? (candidate as string) : defaultId;
  }

  private selectedModel(): ModelOption {
    const { options } = mergeModelOptions(this.settings.model, this.modelCatalog);
    return findModelOption(options, this.modelId) ?? findModelOption(options, DAEMON_DEFAULT_MODEL_ID)!;
  }

  private setModel(modelId: string): void {
    const resolved = this.resolveModelId(modelId);
    if (resolved !== modelId) {
      this.notice("error", `unknown model '${modelId}'; falling back to '${resolved || "daemon default"}'`);
    }
    if (resolved === this.modelId) return;
    this.modelId = resolved;
    this.remember({ modelId: resolved });
    this.post({ type: "modelSelected", modelId: resolved });
  }

  // ---------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------

  private async onApprovalRequested(runId: string, callId: string): Promise<void> {
    const pending = pendingApprovals(this.conversation).find((p) => p.runId === runId && p.approval.callId === callId);
    if (!pending) return;
    if (this.autoAllow.has(runId)) {
      await this.approve(runId, callId, "allow", "autoAllow");
      return;
    }
    this.notifyApproval(pending.approval);
  }

  private notifyApproval(approval: ApprovalInfo): void {
    const summary = summarizeArgs(approval.toolName, approval.argumentsJson);
    const title = `${toolShortName(approval.toolName)} requests approval`;
    const body = [summary, approval.reason ? `Reason: ${approval.reason}` : ""].filter((s) => s !== "").join("\n");
    this.host.notify(title, body);
  }

  /** `PlanProposed` waits for the user; notify when the window is not in front. */
  private notifyPlan(runId: string): void {
    const pending = pendingPlans(this.conversation).find((p) => p.runId === runId);
    if (!pending) return;
    this.host.notify("plan proposed", "The agent proposed a plan and is waiting for your decision.");
  }

  /** Answer a `PlanProposed`: approve as proposed, approve edited text, or reject (the run ends CANCELLED). */
  async decideModeSwitch(runId: string, callId: string, choice: ModeSwitchChoice): Promise<void> {
    const approved = choice === "approve";
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(runId, callId, approved);
    } catch (e) {
      const desc = describeError(e);
      this.log.error(`ApproveTool(modeSwitch ${runId}, ${choice}) failed: ${desc}`);
      this.notice("error", `mode switch decision failed: ${desc}`);
      return;
    }
    const decision = approved ? "approved" : "rejected";
    this.dispatch({ type: "modeSwitchDecided", runId, callId, decision });
    this.post({ type: "modeSwitchDecided", runId, callId, decision });
    this.log.info(`run ${runId}: mode switch ${decision}`);
  }

  async decideQuestions(
    runId: string,
    callId: string,
    choice: "answer" | "skip",
    answer: string,
  ): Promise<void> {
    const skipped = choice === "skip";
    if (!skipped && answer.trim() === "") {
      this.notice("error", "answer is empty");
      return;
    }
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(runId, callId, true, "", "", skipped ? "" : answer.trim(), skipped);
    } catch (e) {
      const desc = describeError(e);
      this.log.error(`ApproveTool(questions ${runId}) failed: ${desc}`);
      this.notice("error", `questions decision failed: ${desc}`);
      return;
    }
    const decision = skipped ? "skipped" : "answered";
    this.dispatch({
      type: "questionsDecided",
      runId,
      callId,
      decision,
      answer: skipped ? null : answer.trim(),
    });
    this.post({
      type: "questionsDecided",
      runId,
      callId,
      decision,
      answer: skipped ? null : answer.trim(),
    });
    this.log.info(`run ${runId}: questions ${decision}`);
  }

  async approvePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): Promise<void> {
    const approved = choice !== "reject";
    const text = choice === "edit" ? editedPlan.trim() : "";
    if (choice === "edit" && text === "") {
      this.notice("error", "the edited plan is empty; reject it instead");
      return;
    }
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(runId, callId, approved, text);
    } catch (e) {
      const desc = describeError(e);
      this.log.error(`ApproveTool(plan ${runId}, ${choice}) failed: ${desc}`);
      this.notice("error", `plan decision failed: ${desc}`);
      return;
    }
    const decision: Exclude<PlanDecision, "pending"> = choice === "reject" ? "rejected" : choice === "edit" ? "edited" : "approved";
    if (this.overlayActive(runId)) {
      this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
        type: "planDecided",
        runId,
        callId,
        decision,
      });
      this.postSubagentDetail();
    } else {
      this.dispatch({ type: "planDecided", runId, callId, decision });
      this.post({ type: "planDecided", runId, callId, decision });
    }
    this.log.info(`run ${runId}: plan ${decision}`);
  }

  async approve(runId: string, callId: string, choice: ApprovalChoice, source: DecisionSource): Promise<void> {
    const approved = choice !== "deny";
    if (choice === "allowAll") this.autoAllow.add(runId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(runId, callId, approved);
    } catch (e) {
      const text = describeError(e);
      this.log.error(`ApproveTool(${runId}, ${callId}, ${approved}) failed: ${text}`);
      this.notice("error", `approval failed: ${text}`);
      return;
    }
    const decision = approved ? "allowed" : "denied";
    if (this.overlayActive(runId)) {
      this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
        type: "approvalDecided",
        runId,
        callId,
        decision,
        source,
      });
      this.postSubagentDetail();
    } else {
      this.dispatch({ type: "approvalDecided", runId, callId, decision, source });
      this.post({ type: "approvalDecided", runId, callId, decision, source });
    }
    this.log.info(`run ${runId} call ${callId}: ${decision} (${source})`);
  }

  // ---------------------------------------------------------------------
  // Sessions & history
  // ---------------------------------------------------------------------

  /** Blank composer. The only path that clears the pane, and always user-initiated. */
  newSession(draftId?: string): void {
    this.closeSubagentOverlay();
    this.clearEditorContext();
    this.timeline.openDraft(draftId);
    this.remember({ selectedSessionRootRunId: null, parentRunId: null });
    if (!this.workspaceRoot) this.fireActive(false);
  }

  /**
   * Blank composer anchored to a finished run: the next turn continues that thread instead of
   * starting a new session root.
   */
  continueFrom(runId: string): void {
    if (!this.workspaceRoot) return;
    this.timeline.openDraft(undefined, { parentRunId: runId });
    this.remember({ selectedSessionRootRunId: null, parentRunId: runId });
  }

  /** Resume after tool/turn budget without leaving the current session pane. */
  async resumeBudget(runId: string): Promise<void> {
    if (!this.workspaceRoot) {
      this.notice("error", "select a workspace first: the agent needs a workspace root");
      return;
    }
    const sessionKey = this.timeline.sessionRootForRun(runId);
    if (sessionKey) {
      const entry = this.timeline.get(sessionKey);
      if (entry) entry.parentRunId = runId;
      this.remember({ parentRunId: runId });
      if (this.activeSessionRootRunId !== sessionKey) {
        await this.alignSessionForSend(sessionKey);
      }
    } else {
      this.timeline.parentRunId = runId;
      this.remember({ parentRunId: runId });
    }
    await this.send("continue", this.mode, this.modelId, { attachActiveFile: false, attachSelection: false }, sessionKey ?? this.activeSessionRootRunId, false);
  }

  async sendHistory(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const root = this.workspaceRoot;
      const runs = await client.listRuns(this.settings.historyLimit);
      const filtered = runs.filter((r) => root === null || sameWorkspace(r.workspace_root, root)).map(toHistoryRun);
      this.post({ type: "history", runs: filtered });
    } catch (e) {
      this.notice("error", `history unavailable: ${describeError(e)}`);
      this.post({ type: "history", runs: [] });
    }
  }

  private async searchFiles(requestId: number, query: string, limit: number): Promise<void> {
    try {
      const paths = await this.host.searchWorkspaceFiles(query, limit);
      this.post({ type: "fileSearchResults", requestId, paths, error: null });
    } catch (e) {
      this.post({ type: "fileSearchResults", requestId, paths: [], error: describeError(e) });
    }
  }

  /** Share the current conversation as a self-contained HTML file. */
  async shareSession(): Promise<void> {
    if (this.conversation.runs.length === 0) {
      this.notice("error", this.settings.locale === "zh-CN" ? "当前没有可分享的对话" : "nothing to share");
      this.post({ type: "shareLink", url: null, error: "nothing to share" });
      return;
    }
    const snapshot = buildSessionShareSnapshot(this.conversation, { workspaceName: this.workspaceName });
    if (!snapshot) {
      this.post({ type: "shareLink", url: null, error: "nothing to share" });
      return;
    }
    try {
      const locale = this.settings.locale === "zh-CN" ? "zh-CN" : "en";
      const html = renderShareHtml(snapshot, this.conversation, { locale });
      const result = await dialog.showSaveDialog({
        title: locale === "zh-CN" ? "分享会话" : "Share session",
        defaultPath: sessionShareFilename(snapshot.title),
        filters: [{ name: "HTML", extensions: ["html"] }],
      });
      if (result.canceled || !result.filePath) {
        this.post({ type: "shareLink", url: null, error: null });
        return;
      }
      await writeFile(result.filePath, html, "utf8");
      clipboard.writeText(result.filePath);
      void shell.openPath(result.filePath);
      this.notice(
        "info",
        locale === "zh-CN"
          ? `会话已分享：${path.basename(result.filePath)}`
          : `Session shared: ${path.basename(result.filePath)}`,
      );
      this.post({ type: "shareLink", url: result.filePath, error: null });
    } catch (e) {
      const err = describeError(e);
      this.notice("error", err);
      this.post({ type: "shareLink", url: null, error: err });
    }
  }

  /**
   * Open a past session. The timeline is rebuilt from the daemon's `run_events` log by
   * `TimelineController.activate`; the disk cache only paints a first frame while that runs.
   * Turns that are still going get a fresh `StreamRun(runId, 0)`, which replays their stored
   * history and then continues live.
   */
  async replay(runId: string): Promise<void> {
    if (this.workspaceRoot && isWorkbenchDemoEnabled(this.workspaceRoot) && isWorkbenchDemoRunId(runId)) {
      await this.replayWorkbenchDemo(runId);
      return;
    }
    const workspaceRoot = this.workspaceRoot;
    if (!workspaceRoot) throw new Error("workspace not set");

    try {
      await this.timeline.activate(runId, workspaceRoot, {
        onLoaded: async (entry, streamRunIds, client) => {
          this.remember({
            parentRunId: entry.parentRunId,
            selectedSessionRootRunId: entry.sessionRootRunId,
          });
          // Every turn in the chain is replayed from seq 0; the daemon sends persisted
          // `run_events` first and then live events on the same subscription.
          for (const runId of streamRunIds) {
            this.startStream(client, runId, 0);
          }
          await Promise.resolve();
          this.fireActive(this.isRunActive);
        },
      });
    } catch (e) {
      const err = describeError(e);
      this.notice("error", err);
      throw new Error(err);
    }
  }

  /** Replay fixture timelines for Workbench UI demo tasks (no daemon StreamRun). */
  private async replayWorkbenchDemo(runId: string): Promise<void> {
    const wsRoot = this.workspaceRoot;
    if (!wsRoot) throw new Error("workspace not set");
    const bundle = getWorkbenchDemoReplay(wsRoot, runId);
    if (!bundle) throw new Error(`demo run ${runId} not found`);

    const sessionRoot = bundle.sessionRootRunId;
    const existing = this.timeline.get(sessionRoot);
    if (existing && normalizeConversationState(existing.conversation).runs.length > 0) {
      this.timeline.focusExisting(sessionRoot);
      return;
    }

    // Fixture turns stand in for a daemon replay: the demo workspace has no `run_events`.
    let conversation = EMPTY_CONVERSATION;
    for (const turn of bundle.turns) {
      conversation = reduceConversation(conversation, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conversation = reduceConversation(conversation, { type: "runEvent", runId: turn.meta.runId, event });
      }
      if (turn.finalize) {
        conversation = reduceConversation(conversation, {
          type: "streamEnded",
          runId: turn.meta.runId,
          error: turn.streamError ?? null,
        });
      }
    }

    const latest = bundle.turns[bundle.turns.length - 1]!;
    const latestRun = conversation.runs.find((r) => r.runId === latest.meta.runId);
    const parentRunId = latestRun && isTerminalStatus(latestRun.status) ? latest.meta.runId : null;

    this.timeline.installFixtureSession(sessionRoot, wsRoot, conversation, parentRunId);
    this.remember({ parentRunId, selectedSessionRootRunId: sessionRoot });
    this.fireActive(this.isRunActive);
  }

  /** Open a child sub-agent run in a modal overlay without replacing the parent session. */
  async openSubagentRun(runId: string): Promise<void> {
    const resolvedRunId = resolveSubagentChildRunId(this.conversation, runId) ?? runId.trim();
    if (!resolvedRunId) {
      this.notice("error", "sub-task run id is missing");
      return;
    }
    if (this.subagentOverlay?.runId === resolvedRunId) {
      this.postSubagentDetail();
      return;
    }
    const token = ++this.subagentOpenToken;
    this.cancelSubagentOverlayLocal();

    const seeded = seedSubagentOverlayConversation(this.conversation, resolvedRunId);
    if (seeded) {
      this.subagentOverlay = { runId: resolvedRunId, conversation: seeded, stream: null };
      this.postSubagentDetail();
    }

    let client: DaemonClient;
    let summary: RunSummaryProto | null;
    try {
      client = await this.daemon.ensureClient();
      summary = await client.getRun(resolvedRunId);
    } catch (e) {
      if (token !== this.subagentOpenToken) return;
      const err = describeError(e);
      this.notice("error", err);
      this.post({
        type: "subagentDetail",
        open: true,
        runId: resolvedRunId,
        conversation: this.subagentOverlay?.conversation ?? EMPTY_CONVERSATION,
        error: err,
      });
      return;
    }
    if (token !== this.subagentOpenToken) return;
    if (!summary) {
      const err = `run ${resolvedRunId} not found`;
      this.notice("error", err);
      this.post({
        type: "subagentDetail",
        open: true,
        runId: resolvedRunId,
        conversation: this.subagentOverlay?.conversation ?? EMPTY_CONVERSATION,
        error: err,
      });
      return;
    }

    this.subagentStreams.get(resolvedRunId)?.cancel();
    this.subagentStreams.delete(resolvedRunId);

    const canonicalRunId = summary.run_id;
    const status = runStatusFromProto(summary.status);
    const parentTask = subagentTaskFromParent(this.conversation, resolvedRunId);
    const prompt = parentTask?.trim()
      ? subtaskModalPrompt(parentTask)
      : subtaskModalPrompt(summary.user_prompt);
    const meta: RunMeta = {
      runId: canonicalRunId,
      prompt,
      parentRunId: summary.parent_run_id || null,
      mode: modeFromProto(summary.approval_mode),
      modelId: modelLabelFromProto(summary.model),
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: Number(summary.created_at_ms) || Date.now(),
      replay: isTerminalStatus(status),
    };
    let conversation = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: meta });
    if (isTerminalStatus(status)) {
      conversation = syncOverlayRunStatus(conversation, canonicalRunId, status, Date.now());
    }
    this.subagentOverlay = { runId: canonicalRunId, conversation, stream: null };
    this.postSubagentDetail();

    const stream = client.streamRun(canonicalRunId, 0, {
      onEvent: (raw) => this.onSubagentOverlayEvent(canonicalRunId, raw),
      onEnd: () => void this.onSubagentOverlayStreamEnded(canonicalRunId, null),
      onError: (err) => void this.onSubagentOverlayStreamEnded(canonicalRunId, describeError(err)),
    });
    if (token !== this.subagentOpenToken) {
      stream.cancel();
      return;
    }
    if (this.subagentOverlay?.runId === canonicalRunId) {
      this.subagentOverlay.stream = stream;
    } else {
      stream.cancel();
    }
  }

  private onSubagentOverlayEvent(runId: string, raw: RunEventProto): void {
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    const ev = normalizeRunEvent(raw);
    if (!ev) return;
    this.subagentOverlay.conversation = reduceConversation(this.subagentOverlay.conversation, {
      type: "runEvent",
      runId,
      event: ev,
    });
    this.postSubagentDetail();
    if (ev.kind === "subagentStarted") {
      this.watchSubagent(runId, ev.childRunId);
    } else if (ev.kind === "subagentFinished") {
      this.subagentStreams.get(ev.childRunId)?.cancel();
      this.subagentStreams.delete(ev.childRunId);
    }
  }

  private async onSubagentOverlayStreamEnded(runId: string, error: string | null): Promise<void> {
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    this.subagentOverlay.stream = null;

    if (!error) {
      try {
        const client = await this.daemon.ensureClient();
        const summary = await client.getRun(runId);
        if (summary && this.subagentOverlay?.runId === runId) {
          const status = runStatusFromProto(summary.status);
          if (isTerminalStatus(status)) {
            this.subagentOverlay.conversation = syncOverlayRunStatus(
              this.subagentOverlay.conversation,
              runId,
              status,
              Date.now(),
            );
          }
        }
      } catch {
        /* fall through to streamEnded */
      }
    }

    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    this.subagentOverlay.conversation = reduceConversation(this.subagentOverlay.conversation, {
      type: "streamEnded",
      runId,
      error,
    });
    this.postSubagentDetail();
    if (error) this.log.error(`sub-agent overlay ${runId}: stream error: ${error}`);
  }

  /** Cancel overlay streams without notifying the webview (before swapping to another child run). */
  private cancelSubagentOverlayLocal(): void {
    this.subagentOverlay?.stream?.cancel();
    this.subagentOverlay = null;
  }

  closeSubagentOverlay(): void {
    if (!this.subagentOverlay) return;
    this.cancelSubagentOverlayLocal();
    this.post({ type: "subagentDetail", open: false, runId: "", conversation: EMPTY_CONVERSATION, error: null });
  }

  private postSubagentDetail(): void {
    if (!this.subagentOverlay) return;
    this.post({
      type: "subagentDetail",
      open: true,
      runId: this.subagentOverlay.runId,
      conversation: normalizeConversationState(this.subagentOverlay.conversation),
      error: null,
    });
  }

  private overlayActive(runId: string): boolean {
    return this.subagentOverlay?.runId === runId;
  }

  /**
   * Sidebar-selected session. Rebuilding always goes through `replay()` (daemon replay); the
   * disk cache only supplies the optimistic first paint inside `TimelineController`.
   */
  private async restoreSelectedSession(sessionRootRunId: string, workspaceRoot: string): Promise<void> {
    if (this.workspaceRoot === null || !sameWorkspace(this.workspaceRoot, workspaceRoot)) {
      this.switchWorkspaceForReplay(workspaceRoot, workspaceName(workspaceRoot));
    }
    try {
      await this.replay(sessionRootRunId);
    } catch {
      /* `replay` already posted an error frame and notified the user */
    }
  }

  /**
   * Resume subscriptions after a daemon reconnect or renderer reload, for a timeline that is
   * already built. Unlike session load this resumes from `run.lastSeq` rather than 0, because the
   * rows below that seq are already applied — but only for runs the daemon still reports as live.
   * A run that finished while the socket was down is closed out from its status instead.
   */
  private async ensureStreamsForConversation(client: DaemonClient, conversation: ConversationState): Promise<void> {
    for (const run of normalizeConversationState(conversation).runs) {
      if (isTerminalStatus(run.status)) continue;

      try {
        const summary = await client.getRun(run.runId);
        const dbStatus = runStatusFromProto(summary?.status);
        if (isTerminalStatus(dbStatus)) {
          this.applyRunTerminal(run.runId, dbStatus);
          continue;
        }
      } catch (e) {
        this.log.warn(`run ${run.runId}: could not sync status before stream: ${describeError(e)}`);
      }

      if (!this.runStreams.has(run.runId)) {
        this.startStream(client, run.runId, run.lastSeq);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Checkpoints
  // ---------------------------------------------------------------------

  async sendCheckpoints(runId: string): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const list = await client.listCheckpoints(runId);
      this.post({ type: "checkpoints", runId, checkpoints: list.map(toCheckpointEntry), error: null });
    } catch (e) {
      this.post({ type: "checkpoints", runId, checkpoints: [], error: describeError(e) });
    }
  }

  async sendCompactionArchive(compactionId: string): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const r = await client.getCompactionArchive(compactionId);
      this.post({
        type: "compactionArchive",
        compactionId,
        archive: {
          compactionId: r.compaction_id ?? compactionId,
          runId: r.run_id ?? "",
          createdAtMs: Number(r.created_at_ms ?? 0),
          messagesBeforeJson: r.messages_before_json ?? "",
          replacedMiddleJson: r.replaced_middle_json ?? "",
          summaryText: r.summary_text ?? "",
        },
        error: null,
      });
    } catch (e) {
      this.post({ type: "compactionArchive", compactionId, archive: null, error: describeError(e) });
    }
  }

  private async restoreCheckpoint(runId: string, checkpointId: string): Promise<void> {
    const run = this.conversation.runs.find((r) => r.runId === runId);
    const count = run?.changes?.files.length ?? 0;
    const isUndo = run?.restored?.undoCheckpointId === checkpointId;
    const what = isUndo
      ? `undo the last restore of run ${runId.slice(0, 8)}`
      : `restore ${count > 0 ? `${count} file${count === 1 ? "" : "s"}` : "the workspace"} to the state before run ${runId.slice(0, 8)}`;
    const confirmed = await this.host.confirm(`${what}? Files changed on disk since then will be overwritten.`, "Restore");
    if (!confirmed) return;
    try {
      const client = await this.daemon.ensureClient();
      const res = await client.restoreCheckpoint(checkpointId);
      const byStatus = new Map<string, number>();
      for (const f of res.files ?? []) byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1);
      const restored = byStatus.get("RESTORE_FILE_STATUS_RESTORED") ?? 0;
      const deleted = byStatus.get("RESTORE_FILE_STATUS_DELETED") ?? 0;
      const skipped = byStatus.get("RESTORE_FILE_STATUS_SKIPPED") ?? 0;
      const failed = (res.files ?? []).filter((f) => f.status === "RESTORE_FILE_STATUS_FAILED");
      const parts = [`${restored} restored`, `${deleted} deleted`];
      if (skipped > 0) parts.push(`${skipped} skipped (too large to snapshot)`);
      if (failed.length > 0) parts.push(`${failed.length} failed`);
      this.log.info(`checkpoint ${checkpointId} restored (${parts.join(", ")}); undo checkpoint ${res.undo_checkpoint_id}`);
      for (const f of failed) this.log.error(`restore ${f.path}: ${f.detail}`);
      if (run) {
        // seq 0 = not part of the daemon sequence; the reducer skips de-duplication for it.
        const event: RunEvent = {
          seq: 0,
          timestampMs: Date.now(),
          kind: "checkpointRestored",
          checkpointId,
          undoCheckpointId: res.undo_checkpoint_id,
          restored,
          deleted,
          skipped,
          failed: failed.length,
        };
        this.dispatch({ type: "runEvent", runId, event });
        this.post({ type: "runEvent", runId, event });
      }
      this.notice(failed.length > 0 ? "error" : "info", `checkpoint restored: ${parts.join(", ")}. Undo checkpoint id: ${res.undo_checkpoint_id}`);
    } catch (e) {
      const text = describeError(e);
      this.log.error(`RestoreCheckpoint(${checkpointId}) failed: ${text}`);
      this.notice("error", `restore failed: ${text}`);
    }
  }

  // ---------------------------------------------------------------------
  // Files / diffs → Monaco panel
  // ---------------------------------------------------------------------

  private async openDiff(toolName: string, argumentsJson: string, preview: string): Promise<void> {
    const root = this.workspaceRoot;
    const target = toolTargetPath(toolName, argumentsJson);
    const title = `${toolShortName(toolName)}: ${target ?? "preview"}`;

    if (root && target) {
      const current = await this.host.readWorkspaceFile(root, target);
      const proposed = computeProposedContent(toolName, argumentsJson, current);
      if (proposed !== null) {
        this.host.pushDesktop({ type: "openDiff", title: `${title} (proposed)`, path: target, original: current ?? "", modified: proposed });
        return;
      }
    }
    const sides = splitUnifiedDiff(preview);
    if (sides) {
      this.host.pushDesktop({ type: "openDiff", title: `${title} (hunks only)`, path: target ?? null, original: sides.before, modified: sides.after });
      return;
    }
    if (preview.trim() === "") {
      this.notice("info", "this tool call has no preview");
      return;
    }
    this.host.pushDesktop({ type: "openDiff", title: `${title} (raw)`, path: null, original: "", modified: preview });
  }

  /**
   * A file clicked in a tool card, a `FilesChanged` card or the explorer.
   *
   * When the path belongs to a run's `FilesChanged` summary the panel gets a diff
   * against the run's checkpoint (`GetCheckpointFile` = the content before the run
   * started) instead of the plain file; anything else opens as a file. Path
   * containment is enforced again by the renderer's read request (main/files.ts).
   */
  private async openFile(rel: string, line?: number, endLine?: number): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) return;
    const resolved = await resolveReadablePath(root, rel);
    const openPath = resolved?.rel ?? rel;
    const changed = line === undefined ? this.changedFileCheckpoint(openPath) : null;
    if (changed) {
      const opened = await this.openChangedFileDiff(root, openPath, changed.checkpointId, changed.runId);
      if (opened) return;
      if (await this.openGitWorkingTreeDiff(root, openPath)) return;
    }
    this.host.pushDesktop({ type: "openFile", path: openPath, line, endLine });
  }

  /** Newest run that reported `rel` in its `FilesChanged` summary; null when the file was not touched by a run. */
  private changedFileCheckpoint(rel: string): { runId: string; checkpointId: string } | null {
    for (let i = this.conversation.runs.length - 1; i >= 0; i -= 1) {
      const run = this.conversation.runs[i];
      if (!run?.changes || run.changes.checkpointId === "") continue;
      if (run.changes.files.some((f) => f.path === rel)) {
        return { runId: run.runId, checkpointId: run.changes.checkpointId };
      }
    }
    return null;
  }

  /** True once a diff was pushed; false when there is no usable base and the caller should open the file. */
  private async openChangedFileDiff(root: string, rel: string, checkpointId: string, runId: string): Promise<boolean> {
    let client: DaemonClient;
    try {
      client = await this.daemon.ensureClient();
    } catch (e) {
      this.log.info(`diff base for ${rel} unavailable (daemon unreachable: ${describeError(e)}); trying git`);
      return this.openGitWorkingTreeDiff(root, rel);
    }
    const result = await checkpointFileBase(client, checkpointId, rel, DIFF_BASE_MAX_BYTES);
    if (!result.ok) {
      this.log.info(
        `no checkpoint base for ${rel} in run ${runId} (${result.reason === "error" ? result.detail : result.reason}); trying git`,
      );
      return this.openGitWorkingTreeDiff(root, rel);
    }
    const current = await this.host.readWorkspaceFile(root, rel);
    if (current !== null && current === result.base.text) {
      this.log.info(`${rel} matches its checkpoint content in run ${runId}; trying git`);
      return this.openGitWorkingTreeDiff(root, rel);
    }
    const title = `${rel} — 运行前 vs 当前${result.base.truncated ? " (基线截断)" : ""}`;
    this.host.pushDesktop({ type: "openDiff", title, path: rel, original: result.base.text, modified: current ?? "" });
    return true;
  }

  /** Git HEAD（新文件则为空）vs 工作区；与 Cursor 的 SCM diff 一致。 */
  private async openGitWorkingTreeDiff(root: string, rel: string): Promise<boolean> {
    if (!(await isGitRepo(root))) return false;
    const current = await this.host.readWorkspaceFile(root, rel);
    if (current === null) return false;
    const head = (await gitHeadFileText(root, rel, DIFF_BASE_MAX_BYTES)) ?? "";
    if (head === current) return false;
    const gitLine = await gitStatusShort(root, rel);
    const suffix = gitLine ? ` · ${gitLine}` : "";
    const title = `${rel} — git HEAD vs 工作区${suffix}`;
    this.host.pushDesktop({ type: "openDiff", title, path: rel, original: head, modified: current });
    return true;
  }

  private async autoOpenRunDiff(runId: string, checkpointId: string, files: FileChange[]): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) return;
    const target = files.find((f) => f.kind !== "deleted") ?? files[0];
    if (!target || target.kind === "deleted") return;
    const opened =
      (await this.openChangedFileDiff(root, target.path, checkpointId, runId)) ||
      (await this.openGitWorkingTreeDiff(root, target.path));
    if (opened) {
      this.notice("info", `已打开 ${target.path} 的修改对比；点击「文件变更」中文件名可切换查看`);
    }
  }

  // ---------------------------------------------------------------------
  // Internals — timeline access
  //
  // All session state lives in `this.timeline`. These are the thin accessors the rest of
  // the class uses; none of them decides what the timeline contains.
  // ---------------------------------------------------------------------

  /**
   * Wait for a session switch in flight so the caller reads the session the user actually
   * picked. Without it, a message typed right after clicking a sidebar task is created
   * against the previous session — as a parallel branch when that session still has a live run.
   */
  private async settleSessionLoad(): Promise<void> {
    await this.timeline.settle();
  }

  /** Timeline owning a run, wherever it lives (background sessions included). */
  private conversationForRun(runId: string): { sessionKey: string | null; conversation: ConversationState } {
    const { sessionRootRunId, conversation } = this.timeline.conversationForRun(runId);
    return { sessionKey: sessionRootRunId, conversation };
  }

  /**
   * Apply a run event to whichever session owns the run, and forward it to the renderer only
   * when that session is the focused one. Background runs keep accumulating silently.
   */
  private emitRunUpdate(
    runId: string,
    action: Extract<Parameters<typeof reduceConversation>[1], { type: "runEvent" | "streamEnded" }>,
  ): void {
    if (!runId) {
      this.log.warn("emitRunUpdate: missing runId; skipped");
      return;
    }
    const applied = this.timeline.applyRunAction(runId, action);
    if (!applied || !applied.focused) return;
    if (action.type === "streamEnded") {
      this.post({ type: "streamEnded", runId: action.runId, error: action.error });
    } else {
      this.post({ type: "runEvent", runId: action.runId, event: action.event });
    }
  }

  /** Drop cached rows for the focused session and rebuild from the daemon (Reconcile). */
  async reconcileCurrentSessionFromDaemon(): Promise<void> {
    const root = this.workspaceRoot;
    const sessionRoot = this.activeSessionRootRunId ?? this.rememberedSelectedRoot();
    if (!root || !sessionRoot) {
      this.notice("error", "no session selected to reload");
      return;
    }
    this.runStreamsRestarted.clear();
    await this.timeline.reconcileFocused(root);
  }

  /** Session root owning a non-terminal run, if any (background sessions included). */
  private findLiveRunSessionRoot(): string | null {
    return this.timeline.liveSessionRoot();
  }

  private registerRunSession(runId: string, sessionRootRunId: string): void {
    this.timeline.attachRun(runId, sessionRootRunId);
    this.flushOrphanRunEvents(runId);
  }

  private runInConversation(runId: string): boolean {
    return normalizeConversationState(this.conversation).runs.some((r) => r.runId === runId);
  }

  /** Apply an action to the focused session. Run-scoped events go through `emitRunUpdate`. */
  private dispatch(action: Parameters<typeof reduceConversation>[1]): void {
    const runId = "runId" in action ? action.runId : "run" in action ? action.run.runId : null;
    if (runId !== null) {
      this.timeline.applyRunAction(runId, action);
      return;
    }
    this.conversation = reduceConversation(this.conversation, action);
  }

  private remember(patch: Partial<WorkspaceSession>): void {
    if (this.workspaceRoot) this.memory.setSession(this.workspaceRoot, patch);
  }

  /** Sidebar-selected session root for the current workspace, if any. */
  private rememberedSelectedRoot(): string | null {
    const root = this.workspaceRoot;
    if (!root) return null;
    return this.memory.session(root)?.selectedSessionRootRunId ?? null;
  }

  /**
   * Sidebar highlight changed. Selecting a session always goes through daemon replay; selecting
   * nothing opens the blank composer.
   */
  async selectSession(sessionRootRunId: string | null): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) return;
    this.remember({ selectedSessionRootRunId: sessionRootRunId });
    if (!sessionRootRunId) {
      if (this.sessionView.phase === "draft" && normalizeConversationState(this.conversation).runs.length === 0) {
        return;
      }
      this.timeline.openDraft();
      return;
    }
    try {
      await this.replay(sessionRootRunId);
    } catch {
      // `replay` already posted an error frame and a notice.
    }
  }

  /**
   * Parent for the next CreateRun: explicit continue-from, the focused session's anchor, or the
   * last finished turn on its timeline.
   */
  private parentRunIdForCreate(): string | null {
    if (this.parentRunId) return this.parentRunId;
    const conv = normalizeConversationState(this.conversation);
    for (let i = conv.runs.length - 1; i >= 0; i -= 1) {
      const run = conv.runs[i];
      if (!run || run.replay) continue;
      if (isTerminalStatus(run.status)) return run.runId;
    }
    return null;
  }

  private fireActive(active: boolean): void {
    for (const l of this.activeListeners) l(active);
  }

  private post(msg: HostToWebview): void {
    this.host.post(msg);
  }

  private notice(level: "info" | "error", message: string): void {
    if (level === "info") {
      this.log.info(message);
      return;
    }
    this.post({ type: "notice", level, message });
  }

  usage() {
    return conversationUsage(this.conversation);
  }

  dispose(): void {
    this.disposed = true;
    this.closeSubagentOverlay();
    this.cancelAllRunStreams();
    for (const s of this.subagentStreams.values()) s.cancel();
    this.subagentStreams.clear();
    this.activeListeners.clear();
  }
}

function toHistoryRun(r: RunSummaryProto): HistoryRun {
  return {
    runId: r.run_id,
    prompt: r.user_prompt,
    status: runStatusFromProto(r.status),
    createdAtMs: Number(r.created_at_ms) || 0,
    parentRunId: r.parent_run_id || null,
    mode: modeFromProto(r.approval_mode),
    modelId: modelLabelFromProto(r.model),
    subagent: isSubagentKind(r.kind),
  };
}

function toCheckpointEntry(c: CheckpointSummaryProto): CheckpointEntry {
  return {
    checkpointId: c.checkpoint_id,
    label: c.label ?? "",
    createdAtMs: Number(c.created_at_ms) || 0,
    fileCount: Number(c.file_count) || 0,
  };
}

