// Orchestrates one chat session: CreateRun → StreamRun → approvals → next turn.
//
// The controller owns the authoritative `ConversationState` (via the shared
// reducer) and forwards every state transition to the webview as a message.
// It also raises native notifications for approvals so a run blocked in
// AWAITING_APPROVAL can be handled while the sidebar is hidden.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import { checkpointFileBase } from "@laji/client-core/daemon/checkpoint";
import type { DaemonClient, RunStream } from "@laji/client-core/daemon/client";
import {
  describeError,
  friendlyStreamErrorMessage,
  isOversizedStreamMessageError,
  isStreamResumeRetryable,
} from "@laji/client-core/daemon/errors";
import type { DaemonManager, Logger } from "@laji/client-core/daemon/lifecycle";
import { buildSessionShareSnapshot, renderShareHtml, sessionShareFilename } from "@laji/client-core/shared/export";
import { readWorkspaceAttachmentPreview } from "./attachmentPreview";
import { isImagePath } from "@laji/client-core/shared/prompt";
import { readModelInteractions } from "./model-interactions-read";
import { saveWorkspacePaste } from "./savePaste";
import { ReplayPostHold, batchHeldEvents } from "./replay-post-hold";
import { immediateReplayRunIds } from "./session-replay-window";
import { sessionViewForConversation } from "./session-view-frame";
import { summarizeArgs, toolShortName, toolTargetPath } from "../shared/args";
import { isTerminalStatus, normalizeRunEvent, runStatusFromProto } from "../shared/events";
import type { RunEvent, RunStatus } from "../shared/events";
import { toolCancelModeToProto } from "../shared/messages";
import type {
  ApprovalChoice,
  HostToWebview,
  ModeSwitchChoice,
  PlanChoice,
  SendOptions,
  ToolCancelMode,
  WebviewToHost,
} from "../shared/messages";
import type {
  ApprovalInfo,
  CheckpointEntry,
  ConversationState,
  DecisionSource,
  EditorContext,
  HistoryRun,
  ModelOption,
  PanelConfig,
  PlanDecision,
  RunMeta,
  TokenUsage,
  UiMode,
  UiToolSurface,
  ComposerConnectorOption,
  ComposerExpertOption,
  ComposerSkillOption,
} from "../shared/model";
import { mcpServersToComposerConnectors } from "@laji/client-core/shared/connectors";
import { DAEMON_DEFAULT_MODEL_ID, EMPTY_CONVERSATION } from "../shared/model";
import { uiModeFromSwitchTarget } from "@laji/client-core/shared/ui-mode";
import { buildModelOptions, findModelOption, modelSpecForCreateRun } from "../shared/models";
import type { ModelSettings } from "../shared/models";
import { buildContextHintsPathsForWire, explicitPathsForWire, mergeRunDisplayAttachmentPaths, parsePrompt, skillWirePaths, toSelectionHint } from "../shared/prompt";
import type { ApprovalModeProto, CheckpointSummaryProto, CreateRunRequestProto, DaemonModelCatalog, RunEventProto, RunSummaryProto, SelectionProto } from "../shared/protocol";
import { isSubagentKind, modeFromProto, modelLabelFromProto, toolSurfaceToProto } from "../shared/summary";
import {
  activeRun,
  collectSubagentWatchHints,
  conversationUsage,
  mirroredChildSeedStatus,
  normalizeConversationState,
  parseSpawnSubagentOutput,
  pendingApprovals,
  pendingPlans,
  prepareSubagentOverlayAfterSummary,
  reduceConversation,
  resolveSubagentChildRunId,
  seedSubagentOverlayConversation,
  subagentTaskFromParent,
  syncOverlayRunStatus,
} from "../shared/reducer";
import { isSpawnSubagentToolName } from "@laji/client-core/shared/subagent-spawn";
import {
  createRunFieldsFromComposer,
  sandboxScopeFromRunPolicy,
  runPolicyFromUiMode,
  type UiSandboxScope,
  type UiMemoryPolicy,
} from "@laji/client-core/shared/run-policy";
import { subtaskModalPrompt } from "@laji/client-core/shared/subagent-display";
import {
  mergeDesktopToolStore,
  publishCodeComposerState,
  publishCodeToolDefaults,
  readBridgedComposerState,
  writeDesktopSessionToolSelection,
  writeDesktopWorkspaceToolDefaults,
} from "./desktopState";
import { listComposerExperts, listComposerSkills } from "@laji/client-core/shared/laji-assets";
import {
  composerToolSelection,
  DRAFT_SESSION_KEY,
  emptyToolSelection,
  patchSessionToolSelection,
  patchWorkspaceToolDefaults,
  migrateSessionToolSelection,
  readToolSelectionStore,
  type ToolSelectionStore,
} from "./toolSelection";
import { computeProposedContent, parseUnifiedDiff, splitUnifiedDiff } from "../shared/diff";
import { editorContext, openWorkspaceFiles, pickWorkspaceFile, workspaceDiagnostics, workspaceName, workspaceRoot, workspaceTerminals } from "./context";
import { searchWorkspaceFiles } from "./fileSearch";
import type { DiffContentProvider } from "./DiffContentProvider";
import { mergeModelOptions } from "../shared/models";
import type { RunItem } from "@laji/client-core/shared/model";
import type { RunListEntry } from "@laji/client-core/shared/run-list";
import { applyCustomTaskTitles, readDesktopTaskTitles } from "@laji/client-core/shared/desktop-task-titles";
import { isDesktopSessionSyncFresh, readDesktopSessionSync } from "@laji/client-core/shared/desktop-session-sync";
import type { DesktopSessionSync } from "@laji/client-core/shared/desktop-session-sync";
import { desktopUiPrefsKey, type DesktopUiPrefs } from "@laji/client-core/shared/desktop-ui-prefs";
import {
  collectSessionChain,
  resolveSessionRoot,
  sameWorkspace,
  sessionTaskKey,
  toRunListEntry,
} from "@laji/client-core/shared/run-list";
import { listSidebarRunsForWorkspace } from "./sidebarRuns";

export interface SessionSettings {
  model: ModelSettings;
  defaultMode: UiMode;
  includeOpenFiles: boolean;
  historyLimit: number;
}

export type Poster = (msg: HostToWebview) => void;

const MODE_TO_PROTO: Record<UiMode, ApprovalModeProto> = {
  ask: "APPROVAL_MODE_ASK",
  auto: "APPROVAL_MODE_AUTO",
  readonly: "APPROVAL_MODE_READ_ONLY",
  plan: "APPROVAL_MODE_PLAN",
  debug: "APPROVAL_MODE_DEBUG",
};

const STATE_KEY_MODE = "nerve.chat.mode";
const STATE_KEY_SANDBOX = "nerve.chat.sandboxScope";
const STATE_KEY_PARENT = "nerve.chat.parentRunId";
const STATE_KEY_MODEL = "nerve.chat.modelId";
const STATE_KEY_MEMORY = "nerve.chat.memoryPolicy";
const STATE_KEY_TOOL_SURFACE = "nerve.chat.toolSurface";
const STATE_KEY_DISMISSED = "nerve.chat.dismissedTaskKeys";
const STATE_KEY_TOOLS = "nerve.chat.toolSelection";
/** Max GetRun lookups per sidebar refresh when ListRuns dropped session roots. */
const SIDEBAR_ROOT_HYDRATE_MAX = 24;
/** ListRuns limit when discovering delegated children (daemon clamps to ~200). */
const SUBAGENT_MIRROR_LIST_LIMIT = 200;
/**
 * Sub-agent overlay frame cadence. The overlay used to post its full conversation, and a streaming
 * child run emits hundreds of deltas per second — one IPC message + one modal re-render per delta
 * froze the detail view while the run was still alive. Streaming progress now rides
 * `subagentDetailEvents` (deltas only) on this cadence; the full snapshot is demoted to a keyframe.
 * Same design as the desktop host (`apps/laji-agent/src/main/session.ts`).
 */
const SUBAGENT_DETAIL_POST_MIN_INTERVAL_MS = 150;
/**
 * Keyframe interval for the overlay's full snapshot while it streams. Incremental frames carry only
 * what changed, so this bounds how long a dropped batch can leave the modal stale: the next
 * keyframe heals it instead of the user having to close and reopen the modal.
 */
const SUBAGENT_DETAIL_KEYFRAME_MS = 1_000;
/** Overlay streaming-delta coalescing cadence; matches the main feed's run-event batch flush. */
const SUBAGENT_OVERLAY_DELTA_FLUSH_MS = 40;
/** Overlay stream resync: transient drops retry instead of freezing the modal mid-run. */
const SUBAGENT_OVERLAY_STREAM_MAX_RETRIES = 3;
const SUBAGENT_OVERLAY_STREAM_RETRY_MS = 1_000;
/**
 * 弹层活性看门狗：轮询间隔、静默判据、连续自愈上限。
 *
 * `onSubagentOverlayStreamEnded` 只覆盖「流被关掉」那一种断法；更安静的一种是流没关、就是不吐帧，
 * 弹层于是永久停在最后一帧。判据不用猜：宿主镜像（卡片的数据源）已前进、弹层水位不动，就是这条
 * 通道漏了，按用户手动恢复的同一步自愈（本地取消 + 重新打开）。
 */
const OVERLAY_LIVENESS_TICK_MS = 1_000;
const OVERLAY_LIVENESS_IDLE_MS = 5_000;
const MAX_OVERLAY_LIVENESS_RESYNCS = 3;
/**
 * How many times a run's stream is re-established after a dropped connection before the controller
 * stops retrying. Bounds reconnect loops when the daemon keeps failing the same stream.
 */
const MAX_STREAM_RESUME_ATTEMPTS = 3;
/**
 * Backoff before the single automatic resume attempted after an oversized stream frame. One hit is
 * usually transient (the offending frame was a one-off large tool result); the daemon-side spill
 * changes keep subsequent frames small, so a retry from `lastSeq` normally succeeds.
 */
const OVERSIZED_RESUME_DELAY_MS = 1500;
/**
 * Child mirror streams: how long a failed open / mid-stream error suppresses the next attempt, how
 * soon the controller retries on its own, and the attempt budget before the row is left in the
 * honest「状态未同步」state. A mirror that cannot be re-established must stop pretending to track a
 * child — a seeded placeholder is never evidence that the child is still running.
 */
const SUBAGENT_MIRROR_BACKOFF_MS = 1_000;
const SUBAGENT_MIRROR_RETRY_MS = 3_000;
const SUBAGENT_MIRROR_MAX_ATTEMPTS = 3;

/**
 * 权威水位对账周期（对齐 K8s informer 的「无条件 relist」）。与 Agent 主窗口同值：只在面板
 * 挂着时跑，空闲会话一轮就是读一次内存里的 `lastSeq`，零成本。
 */
const PROJECTION_CHECK_INTERVAL_MS = 15_000;

export class SessionController implements vscode.Disposable {
  private conversation: ConversationState = EMPTY_CONVERSATION;

  /**
   * 回放批次门：按住期间逐条 `runEvent` 不往渲染端发，批次收尾时补**一份**整对话快照。
   *
   * 语义与 Agent 主窗口的 `holdReplay` 一致（见 `replay-post-hold.ts` 的头注）。渲染端的行归并
   * 本身幂等，但「逐条发 + 每帧重排」正是打开长会话掉帧的来源）。
   *
   * 按住的行走 **回灌** 而不是丢弃：VS Code 的快照走不可信合并（`bootstrapFromUntrustedCache`
   * 在缓存行 `lastSeq > 0` 时让缓存胜出），丢掉的行没人补。顺序固定为「先回灌行、再补快照」
   * （见 `replay-post-hold.ts` 的 `release()`）。
   */
  private static readonly HELD_EVENT_BUFFER_MAX = 1_500;
  private readonly replayPostHold = new ReplayPostHold<{ runId: string; event: RunEvent }>({
    onFlush: (items) => this.flushHeldRunEvents(items),
    onRelease: () => {
      this.post(this.sessionSnapshotMessage());
      // 回放期间压下的审批通知在这里补：只有「批次结束后仍然 pending」的调用才值得弹窗。
      this.sweepPendingApprovals();
    },
  });
  /**
   * 已经弹过原生通知的审批（`runId:callId`）。
   *
   * 回放会把存下来的每条 `approval_requested` 重新送一遍，`tool_finished` 要几十毫秒后才把它
   * 关掉；没有这个集合，同一条审批在长回放里会被弹好几次。
   */
  private readonly notifiedApprovals = new Set<string>();

  /**
   * 回灌被按住的回放行：**每轮一帧** `runEventBatch`，行序保持原序。
   *
   * 与桌面宿主同一出站形状（`apps/laji-agent/src/main/run-event-post-buffer.ts:201` 的
   * `{ type: "runEventBatch", runId, events }`，即 `replayBatchHolds` + `timeline.postFocused()`
   * 交付的那一帧）：按住期间不分帧外发，落定后一次交付；渲染端 `state.ts` 的
   * `case "runEventBatch"` 与逐条 `runEvent` 等价。
   */
  private flushHeldRunEvents(items: readonly { runId: string; event: RunEvent }[]): void {
    for (const frame of batchHeldEvents(items)) {
      this.post({ type: "runEventBatch", runId: frame.runId, events: frame.events });
    }
  }
  /** Runs in the session currently on screen; gates event forwarding (see `runInConversation`). */
  private readonly sessionRunIds = new Set<string>();
  /**
   * 懒加载历史：这条会话里「已播种骨架、但还没回放」的轮次（链序，最旧在前）。
   *
   * 打开会话时只立即回放最新几轮，剩下的等渲染端滚到骨架行时点名要（`loadRun`）。整条链一次性
   * 全放出去，长会话（Agent 侧同类会话实测 182k 事件 / 36MB）打开就是几十秒的 Loading。
   */
  private deferredRunIds: string[] | null = null;
  /** Anchor for the next turn while a replayed session is shown; set by `replaySession`. */
  private replayParentRunId: string | null = null;
  private parentRunId: string | null;
  private mode: UiMode;
  private sandboxScope: UiSandboxScope;
  /** 新建会话的三个场景（文档问答 / 代码开发 / Plan）里的「工具面」；`auto` = 让引擎路由。 */
  private toolSurface: UiToolSurface;
  /** 记忆档位；与 Agent 窗口同源（`session.memoryPolicy`），未同步过时为 `inherit`。 */
  private memoryPolicy: UiMemoryPolicy;
  /** Composer mode before an in-run switch to Plan; restored when the plan is rejected. */
  private modeBeforePlan: UiMode | null = null;
  private modelId: string;
  /** Live StreamRun handles keyed by run id (multitask may stream several runs). */
  private readonly runStreams = new Map<string, RunStream>();
  /** Per-run reconnect/resume attempts after a stream error (cleared on clean end). */
  private readonly streamResumeAttempts = new Map<string, number>();
  /** Runs where the user chose "allow all": later approvals are auto-approved without prompting. */
  private readonly autoAllow = new Set<string>();
  /**
   * Sub-agent streams opened only to surface their approvals (a `general` child in Ask mode
   * blocks in AWAITING_APPROVAL like any run). Keyed by child run id; closed when the child ends.
   */
  private readonly subagentStreams = new Map<string, RunStream>();
  /** Modal overlay for a delegated child run; parent timeline stays visible underneath. */
  private subagentOverlay: { runId: string; conversation: ConversationState; stream: RunStream | null } | null = null;
  /** Bumps on each openSubagentRun; stale async work must not post overlay state. */
  private subagentOpenToken = 0;
  /** Overlay keyframe throttle: leading-edge timer + trailing dirty flag (see `postSubagentDetail`). */
  private subagentDetailPostTimer: ReturnType<typeof setTimeout> | null = null;
  private subagentDetailPostDirty = false;
  /** Applied overlay events queued for the next `subagentDetailEvents` frame. */
  private subagentDetailPendingEvents: RunEvent[] = [];
  private subagentDetailEventTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last full-snapshot keyframe post (see `SUBAGENT_DETAIL_KEYFRAME_MS`). */
  private subagentDetailKeyframeAt = 0;
  /** 弹层流「静默断流→续订」的次数；下一次事件真正到达时清零。 */
  private subagentOverlayResumeAttempts = 0;
  /** 弹层活性看门狗（见 `OVERLAY_LIVENESS_TICK_MS`）。 */
  private subagentOverlayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  private subagentOverlayLivenessInFlight = false;
  /** 上一轮观察到的弹层水位；变化即代表弹层还活着。 */
  private subagentOverlayLivenessSeq = 0;
  private subagentOverlayLivenessIdleSince = 0;
  private subagentOverlayLivenessResyncs = 0;
  /**
   * Overlay streaming-delta coalescing: buffered text deltas reduced in one pass on a short timer.
   * `appendDelta` copies the growing answer string per event, so a fast stream would burn the
   * extension host's CPU rebuilding it hundreds of times per second.
   */
  private subagentOverlayPending: { kind: "delta" | "reasoning"; seq: number; endSeq: number; timestampMs: number; texts: string[] }[] = [];
  private subagentOverlayDeltaTimer: ReturnType<typeof setTimeout> | null = null;
  /** Continuation run announced by `PlanResolved`; streamed once the plan run reaches its terminal status. */
  private pendingContinuation: { planRunId: string; runId: string } | null = null;
  private poster: Poster | null = null;
  /** Agent-window switches; mirrored in `config.uiPrefs` so the webview follows them live. */
  private uiPrefs: DesktopUiPrefs = {};
  private editor: EditorContext;
  private lastUsage: TokenUsage;
  private disposed = false;
  private sessionSyncInFlight: Promise<void> | null = null;
  /** Poll daemon for delegated children when spawn tools block without further parent events. */
  private subagentMirrorPollTimer: ReturnType<typeof setInterval> | null = null;
  private subagentMirrorPollInFlight = false;
  /**
   * 周期下发权威水位（`projectionCheck`）。只在面板 attach 期间跑：渲染端不在场时对账没有接收方。
   */
  private projectionCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** 上一次真正记下来的镜像事实（`hints|spawns|children`）；相同就不重复刷日志。 */
  private subagentMirrorLastFacts: string | null = null;
  /** One-shot replay scans for `subagent_started` events missed on the live parent stream. */
  private readonly subagentScanStreams = new Map<string, RunStream>();
  /** Mirror-stream health per child run; posted only when it flips (see `RunView.mirrorDesynced`). */
  private readonly subagentMirrorHealthPosted = new Map<string, boolean>();
  /** Earliest reopen time per child mirror stream after a failed open / stream error. */
  private readonly subagentStreamBackoffUntil = new Map<string, number>();
  /** Reopen attempts per child mirror stream; bounds retries for a child the daemon keeps refusing. */
  private readonly subagentStreamAttempts = new Map<string, number>();
  /** Pending reopen timers per child mirror stream. */
  private readonly subagentStreamRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Latest `ListModelProfiles` from daemon; null until fetched or unsupported. */
  private modelCatalog: DaemonModelCatalog | null = null;
  /** Online MCP connectors for the composer picker. */
  private connectors: ComposerConnectorOption[] = [];
  /** Last engine-side catalog failure (MCP / models); surfaced in the composer catalog frame. */
  private catalogError: string | null = null;
  private toolStore: ToolSelectionStore;
  private readonly onActiveChange = new vscode.EventEmitter<boolean>();
  private readonly onUsageChange = new vscode.EventEmitter<TokenUsage>();

  readonly onDidChangeActive = this.onActiveChange.event;
  readonly onDidChangeUsage = this.onUsageChange.event;

  constructor(
    private readonly daemon: DaemonManager,
    private readonly diffs: DiffContentProvider,
    private readonly log: Logger,
    private readonly memento: vscode.Memento,
    private settings: SessionSettings,
    private readonly ideBridgeUrl: () => string = () => "",
  ) {
    this.mode = memento.get<UiMode>(STATE_KEY_MODE) ?? settings.defaultMode;
    this.sandboxScope =
      memento.get<UiSandboxScope>(STATE_KEY_SANDBOX) ??
      sandboxScopeFromRunPolicy(runPolicyFromUiMode(this.mode));
    this.parentRunId = memento.get<string | null>(STATE_KEY_PARENT) ?? null;
    this.modelId = this.resolveModelId(memento.get<string | null>(STATE_KEY_MODEL) ?? null);
    this.memoryPolicy = memento.get<UiMemoryPolicy>(STATE_KEY_MEMORY) ?? "inherit";
    this.toolSurface = memento.get<UiToolSurface>(STATE_KEY_TOOL_SURFACE) ?? "auto";
    this.editor = editorContext(workspaceRoot());
    this.lastUsage = conversationUsage(this.conversation);
    this.toolStore = readToolSelectionStore(memento.get(STATE_KEY_TOOLS));
    this.syncToolStoreFromDesktop();
  }

  private currentSessionKey(): string {
    return this.parentRunId ?? DRAFT_SESSION_KEY;
  }

  /** Import workspace / task tool picks published by the Agent when this store has no entry yet. */
  private syncToolStoreFromDesktop(): boolean {
    const root = workspaceRoot();
    if (!root) return false;
    const merged = mergeDesktopToolStore(this.toolStore, root);
    if (merged === this.toolStore) return false;
    this.toolStore = merged;
    return true;
  }

  /**
   * Agent 发布了新选择（`desktop-tool-defaults.json`）：未设过的工具选择照收，输入框状态
   * 也按 LWW 采纳，使开着的面板不用重载就能跟随。
   */
  applyBridgedToolDefaults(): void {
    this.applyBridgedComposerState();
    if (!this.syncToolStoreFromDesktop()) return;
    void this.persistToolStore();
    this.postToolSelection();
    this.postComposerCatalog();
  }

  private async persistToolStore(): Promise<void> {
    await this.memento.update(STATE_KEY_TOOLS, this.toolStore);
    // Code → Agent：把整套选择发布出去，Agent 窗口的「+」菜单才看得到同一份选择。
    publishCodeToolDefaults(this.toolStore);
  }

  private postToolSelection(): void {
    const root = workspaceRoot();
    if (!root) return;
    const sessionKey = this.currentSessionKey();
    const wsKey = root.replace(/\\/g, "/").toLowerCase();
    const workspace = this.toolStore.workspace[wsKey] ?? emptyToolSelection();
    const session = composerToolSelection(this.toolStore, root, sessionKey);
    this.post({
      type: "toolSelection",
      sessionKey,
      skills: session.skills,
      connectors: session.connectors,
      experts: session.experts,
      workspaceSkills: workspace.skills,
      workspaceConnectors: workspace.connectors,
      workspaceExperts: workspace.experts,
    });
  }

  /**
   * Skills + connectors + experts for the composer menus.
   *
   * Skills and experts come from the shared filesystem catalog (same source as the Agent
   * window); connectors come from the engine. Each source is read independently so one
   * failure cannot blank the others, and the reason is posted instead of showing an empty
   * list as if the user had nothing configured.
   */
  private postComposerCatalog(): void {
    const root = workspaceRoot();
    let skills: ComposerSkillOption[] = [];
    let experts: ComposerExpertOption[] = [];
    let enabledExpertIds: string[] = [];
    const errors: string[] = [];
    try {
      skills = listComposerSkills({ workspaceRoot: root });
    } catch (e) {
      errors.push(`skills: ${describeError(e)}`);
    }
    try {
      const catalog = listComposerExperts();
      experts = catalog.experts;
      enabledExpertIds = catalog.enabledIds;
    } catch (e) {
      errors.push(`experts: ${describeError(e)}`);
    }
    if (this.catalogError !== null) errors.push(this.catalogError);
    const error = errors.length > 0 ? errors.join("; ") : null;
    if (error !== null) this.log.warn(`composer catalog incomplete: ${error}`);
    this.post({
      type: "composerCatalog",
      skills,
      connectors: this.connectors,
      experts,
      enabledExpertIds,
      error,
    });
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  attach(poster: Poster): void {
    this.poster = poster;
    this.startProjectionCheckTimer();
  }

  detach(): void {
    this.poster = null;
    this.stopProjectionCheckTimer();
  }

  updateSettings(settings: SessionSettings): void {
    this.settings = settings;
    // A preset removed from settings must not linger as the selected model.
    this.modelId = this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
  }

  /** Agent published new UI switches (`desktop-ui-prefs.json`); repost so open panels follow. */
  updateUiPrefs(prefs: DesktopUiPrefs): void {
    if (desktopUiPrefsKey(prefs) === desktopUiPrefsKey(this.uiPrefs)) return;
    this.uiPrefs = prefs;
    this.post({ type: "config", config: this.panelConfig() });
  }

  /** Called by the extension on active editor / selection changes. */
  refreshEditorContext(): void {
    const next = editorContext(workspaceRoot());
    const same =
      next.path === this.editor.path &&
      next.languageId === this.editor.languageId &&
      next.selection?.startLine === this.editor.selection?.startLine &&
      next.selection?.endLine === this.editor.selection?.endLine &&
      next.selection?.text === this.editor.selection?.text;
    if (same) return;
    this.editor = next;
    this.post({ type: "editorContext", editor: next });
  }

  panelConfig(): PanelConfig {
    const { options, defaultId } = mergeModelOptions(this.settings.model, this.modelCatalog);
    return {
      workspaceName: workspaceName(),
      workspaceRoot: workspaceRoot(),
      models: options,
      defaultMode: this.settings.defaultMode,
      // 新建会话的场景（工具面）默认值：面板记住的上一次选择。
      defaultToolSurface: this.toolSurface,
      defaultModelId: defaultId,
      connectors: this.connectors,
      uiPrefs: this.uiPrefs,
    };
  }

  /**
   * Connectors come from the engine. A failure is recorded (not swallowed) so the catalog
   * frame can say “引擎未连接” instead of pretending the user has no MCP servers.
   */
  private async refreshConnectors(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      let servers;
      try {
        servers = (await client.listMcpServers()).servers ?? [];
      } catch {
        servers = (await client.listTools()).mcp_servers ?? [];
      }
      this.connectors = mcpServersToComposerConnectors(servers);
      this.catalogError = null;
    } catch (e) {
      this.connectors = [];
      this.catalogError = `connectors: ${describeError(e)}`;
    }
    this.post({ type: "config", config: this.panelConfig() });
    this.postComposerCatalog();
  }

  private async refreshModelCatalog(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      this.modelCatalog = await client.listModelProfiles();
    } catch {
      this.modelCatalog = null;
    }
  }

  initMessage(): HostToWebview {
    return {
      type: "init",
      config: this.panelConfig(),
      connection: this.daemon.connection,
      conversation: this.conversation,
      parentRunId: this.parentRunId,
      mode: this.mode,
      sandboxScope: this.sandboxScope,
      memoryPolicy: this.memoryPolicy,
      toolSurface: this.toolSurface,
      modelId: this.modelId,
      editor: this.editor,
      // 恢复动作排在 init 之后异步落地：先告诉渲染端「空时间线是还没到」，别先画草稿页。
      ...(this.pendingSessionBoot() ? { bootSession: true } : {}),
    };
  }

  /**
   * 桌面同步目标：Agent 侧「在编辑器中打开」写下的 pending 会话，仅当当前工作区匹配、
   * 且仍在 TTL 内时有效。判据与 `session-sync.ts` 同源（同一读文件 + 同一新鲜度函数），
   * 以免两处对「这份同步还算不算数」给出不同答案。
   */
  private desktopSyncTarget(): string | null {
    const root = workspaceRoot();
    if (!root) return null;
    let sync: DesktopSessionSync | null;
    try {
      sync = readDesktopSessionSync();
    } catch {
      return null;
    }
    if (!sync) return null;
    if (!isDesktopSessionSyncFresh(sync)) return null;
    if (!sameWorkspace(root, sync.workspaceRoot)) return null;
    return sync.sessionRootRunId;
  }

  /**
   * 这次 `init` 之后是否即将回放一个会话（时间线此刻为空只是因为回放还没到）。
   *
   * 两条来源任一成立即算：新鲜的桌面同步目标，或 memento 里记住的上次会话。渲染端据此按住
   * 首页草稿页 —— 否则「先草稿、后跳会话」的两帧必然出现。
   */
  private pendingSessionBoot(): boolean {
    if (this.conversation.runs.length > 0) return false;
    return this.desktopSyncTarget() !== null || this.parentRunId !== null;
  }

  /**
   * `ready` 之后的面板自恢复：「打开即恢复最后会话」的面板版。
   *
   * 存在新鲜的桌面同步目标时**不**自发回放 —— 那份文件是 Agent 刚写下的权威会话，
   * `session-sync` 会回放它；这里再发一次只会先顶上一个旧会话再被纠正（更难看）。
   * 两条路径都靠 `pendingSessionBoot()` 压住草稿页，视觉上等价。
   */
  private restoreLastSessionOnReady(): void {
    if (this.disposed) return;
    if (this.conversation.runs.length > 0) return;
    if (this.desktopSyncTarget() !== null) return;
    const anchor = this.parentRunId;
    if (!anchor) return;
    void this.replaySession(anchor);
  }

  get isRunActive(): boolean {
    return activeRun(this.conversation) !== null;
  }

  get activeRunId(): string | null {
    return activeRun(this.conversation)?.runId ?? null;
  }

  get usage(): TokenUsage {
    return this.lastUsage;
  }

  async handle(msg: WebviewToHost): Promise<void> {
    switch (msg.type) {
      case "ready":
        await this.refreshModelCatalog();
        await this.refreshConnectors();
        this.modelId = this.resolveModelId(this.modelId);
        if (this.syncToolStoreFromDesktop()) {
          await this.persistToolStore();
        }
        this.post(this.initMessage());
        // 打开面板就把上次的会话顶上来（桌面同步目标优先，见 `restoreLastSessionOnReady`）。
        // 必须排在 `init` 之后：`init` 里的 `bootSession` 是「先别画草稿页」的承诺，回放随后兑现。
        this.restoreLastSessionOnReady();
        // 渲染端那份推迟清单在 `init` 里只被剪枝、不会自己推导，而面板被关掉再打开时它刚重挂、清单
        // 是空的：被推迟的骨架行既不在清单里（滚到它也不会去要），又被 `hasPendingHistory` 当成
        // 「行正在路上」。所以每次 ready 都按宿主这份权威清单补发一次。
        this.postHistoryDeferred();
        this.postComposerCatalog();
        this.postToolSelection();
        await this.sendSidebarRuns();
        return;
      case "requestComposerCatalog":
        this.postComposerCatalog();
        return;
      case "setWorkspaceToolDefaults": {
        const root = workspaceRoot();
        if (!root) return;
        this.toolStore = patchWorkspaceToolDefaults(this.toolStore, root, {
          skills: msg.skills,
          connectors: msg.connectors,
          experts: msg.experts,
        });
        await this.persistToolStore();
        const wsKey = root.replace(/\\/g, "/").toLowerCase();
        const ws = this.toolStore.workspace[wsKey] ?? emptyToolSelection();
        writeDesktopWorkspaceToolDefaults(root, ws);
        this.postToolSelection();
        return;
      }
      case "setSessionToolSelection": {
        const root = workspaceRoot();
        if (!root) return;
        const wsKey = root.replace(/\\/g, "/").toLowerCase();
        const workspaceDefaults = this.toolStore.workspace[wsKey] ?? emptyToolSelection();
        this.toolStore = patchSessionToolSelection(this.toolStore, root, msg.sessionKey, {
          skills: msg.skills,
          connectors: msg.connectors,
          experts: msg.experts,
        }, workspaceDefaults);
        await this.persistToolStore();
        const session = composerToolSelection(this.toolStore, root, msg.sessionKey);
        writeDesktopSessionToolSelection(root, msg.sessionKey, session);
        this.postToolSelection();
        return;
      }
      case "selectSession":
        return;
      case "send":
        await this.send(msg.text, msg.mode, msg.modelId, msg.options, msg.sandboxScope);
        return;
      case "beginTask":
        this.newSession();
        await this.send(msg.text, msg.mode, msg.modelId, msg.options, msg.sandboxScope);
        return;
      case "cancelRun":
        await this.cancel(msg.runId);
        return;
      case "cancelTool":
        await this.cancelTool(msg.runId, msg.callId, msg.mode);
        return;
      case "approve":
        await this.approve(msg.runId, msg.callId, msg.choice, "panel", msg.editedArgumentsJson);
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
        this.newSession();
        return;
      case "continueFrom":
        await this.continueFrom(msg.runId);
        return;
      case "resumeBudget":
        await this.resumeBudget(msg.runId);
        return;
      case "resumeRun":
        await this.resumeRun(msg.runId);
        return;
      case "requestHistory":
        await this.sendHistory();
        return;
      case "requestSidebarRuns":
        await this.sendSidebarRuns();
        return;
      case "dismissSidebarRun":
        await this.dismissSidebarRun(msg.workspaceRoot, msg.sessionRootRunId);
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
      case "loadOlderTurns":
        this.loadOlderTurns();
        return;
      case "loadRun":
        this.loadDeferredRun(msg.runId);
        return;
      case "requestReplay":
        // 水位对账发现渲染端落后：只补差额（`fromSeq` 之后），不回放整份 transcript。
        await this.replayRunRequest(msg.runId, msg.fromSeq);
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
      case "openRunReview":
        await this.openRunReview(msg.runId, msg.checkpointId, msg.paths);
        return;
      case "restoreCheckpoint":
        await this.restoreCheckpoint(msg.runId, msg.checkpointId);
        return;
      case "restartDaemon":
        await vscode.commands.executeCommand("nerve.restartDaemon");
        return;
      case "reconnect":
        await this.reconnectRequested();
        return;
      case "setMode":
        this.mode = msg.mode;
        await this.memento.update(STATE_KEY_MODE, msg.mode);
        if (msg.mode === "plan" || msg.mode === "readonly") {
          this.sandboxScope = "read_only";
          await this.memento.update(STATE_KEY_SANDBOX, this.sandboxScope);
          this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
        }
        this.publishComposerState();
        return;
      case "setSandboxScope":
        this.sandboxScope = msg.sandboxScope;
        await this.memento.update(STATE_KEY_SANDBOX, msg.sandboxScope);
        this.post({ type: "sandboxScopeChanged", sandboxScope: msg.sandboxScope });
        this.publishComposerState();
        return;
      case "setMemoryPolicy":
        this.memoryPolicy = msg.memoryPolicy;
        await this.memento.update(STATE_KEY_MEMORY, this.memoryPolicy);
        this.post({ type: "memoryPolicyChanged", memoryPolicy: this.memoryPolicy });
        this.publishComposerState();
        return;
      case "setToolSurface":
        this.toolSurface = msg.toolSurface;
        await this.memento.update(STATE_KEY_TOOL_SURFACE, this.toolSurface);
        this.post({ type: "toolSurfaceChanged", toolSurface: this.toolSurface });
        this.publishComposerState();
        return;
      case "setModel":
        await this.setModel(msg.modelId);
        return;
      case "openSettings":
        // 自建设置页：L1/L3 可直接改，L2 只读镜像，密钥回 Agent。
        await vscode.commands.executeCommand("nerve.openSettings");
        return;
      case "openConnectors":
        await vscode.commands.executeCommand("workbench.action.openSettings", "nerve.agent.mcp");
        return;
      case "openAgentWindow":
        // 技能/专家目录由 Agent 托管，Code 只读；管理入口就回到 Agent 窗口。
        await vscode.commands.executeCommand("nerve.openAgentWindow");
        return;
      case "pickFile":
        await this.pickFile();
        return;
      case "searchFiles":
        await this.searchFiles(msg.requestId, msg.query, msg.limit);
        return;
      case "readAttachmentPreview":
        await this.readAttachmentPreview(msg.requestId, msg.path);
        return;
      case "savePaste":
        await this.savePaste(msg.requestId, msg.items);
        return;
      case "loadModelInteractions":
        await this.loadModelInteractions(msg.requestId, msg.sessionRootRunId, msg.runId);
        return;
      case "openInBrowser":
        await this.openInBrowser(msg.path);
        return;
      case "copyFilePath":
        await this.copyFilePath(msg.path);
        return;
      case "openPlan":
        await this.openPlan(msg.title, msg.markdown);
        return;
      case "shareSession":
        await this.shareSession();
        return;
      case "showOutput":
        await vscode.commands.executeCommand("nerve.showOutput");
        return;
      case "log":
        this.log[msg.level === "warn" ? "warn" : msg.level === "error" ? "error" : "info"](`[webview] ${msg.message}`);
        return;
    }
  }

  // ---------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------

  async send(
    rawText: string,
    mode: UiMode,
    modelId: string,
    options: SendOptions,
    sandboxScopeFromComposer?: UiSandboxScope,
  ): Promise<void> {
    if (this.isRunActive && !options.parallel) {
      this.notice("error", "a run is still in progress; queue the message or start multitasking");
      return;
    }
    const root = workspaceRoot();
    if (!root) {
      this.notice("error", "workspace not ready; reload the window or open a folder");
      return;
    }
    if (sandboxScopeFromComposer !== undefined) {
      this.sandboxScope = sandboxScopeFromComposer;
      await this.memento.update(STATE_KEY_SANDBOX, this.sandboxScope);
      this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
    }
    this.mode = mode;
    await this.memento.update(STATE_KEY_MODE, mode);
    if (mode === "plan" || mode === "readonly") {
      this.sandboxScope = "read_only";
      await this.memento.update(STATE_KEY_SANDBOX, this.sandboxScope);
      this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
    }
    this.publishComposerState();
    await this.setModel(modelId);
    const model = this.selectedModel();

    const parsed = parsePrompt(rawText);

    // Editor context is read at send time so the chips and the request agree.
    const editor = editorContext(root);
    const explicitPaths = explicitPathsForWire(parsed);
    for (const wire of skillWirePaths(options.skills ?? [])) {
      if (!explicitPaths.includes(wire)) explicitPaths.push(wire);
    }
    if (options.attachActiveFile && editor.path && !explicitPaths.includes(editor.path)) {
      explicitPaths.push(editor.path);
    }
    const hasSkills = (options.skills?.length ?? 0) > 0;
    const hasConnectors = (options.connectors?.length ?? 0) > 0;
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
    // The selection goes out as a structured hint; the daemon renders it into the system prompt
    // (L2, `[context].selection_tokens`) so `user_prompt` stays exactly what the user typed.
    const selections: SelectionProto[] = [];
    let selectionMeta: RunMeta["selection"] = null;
    if (options.attachSelection && editor.path && editor.selection) {
      selections.push(toSelectionHint(editor.path, editor.selection));
      selectionMeta = { path: editor.path, startLine: editor.selection.startLine, endLine: editor.selection.endLine };
    }
    const openFiles = this.settings.includeOpenFiles ? openWorkspaceFiles(root) : [];
    const diagnostics = workspaceDiagnostics(root);
    const terminals = workspaceTerminals();

    const req: CreateRunRequestProto = {
      workspace_root: root,
      user_prompt: parsed.text,
      mode: options.runMode ?? "RUN_MODE_AGENT",
      hints: {
        open_files: openFiles,
        explicit_paths,
        media: media.length > 0 ? media : undefined,
        selections,
        diagnostics,
        terminals,
        ide_bridge_url: this.ideBridgeUrl(),
        ui_locale: vscode.env.language,
      },
      // Zero values let the daemon apply its `normalize_budget` defaults.
      budget: { max_tool_calls: 0, max_output_tokens: 0, max_wall_seconds: 0 },
      model: modelSpecForCreateRun(model.id, model),
      parent_run_id: this.parentRunId ?? "",
      ...createRunFieldsFromComposer(mode, this.sandboxScope),
      tool_surface: toolSurfaceToProto(this.toolSurface),
      mcp_servers: options.connectors?.length ? options.connectors : undefined,
      // Composer 的专家是 per-run 选择（与 Agent 窗口同一套语义）：空数组 = 本 Run 不注入
      // 人格（`none`），没传 = 让 daemon 用 `experts-registry.json`。
      expert:
        options.experts !== undefined
          ? options.experts.length > 0
            ? options.experts.join(",")
            : "none"
          : undefined,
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
      parentRunId: this.parentRunId,
      mode,
      modelId: model.id,
      explicitPaths: mergeRunDisplayAttachmentPaths(explicit_paths, media.map((m) => m.path)),
      openFilesCount: openFiles.length,
      selection: selectionMeta,
      createdAtMs: Date.now(),
      replay: false,
    };
    this.replayParentRunId = null;
    this.dispatch({ type: "runCreated", run: meta });
    this.post({ type: "runCreated", run: meta });
    this.log.info(
      `run ${runId} created (mode=${mode}, model=${model.id || "daemon default"}, parent=${this.parentRunId ?? "-"}, files=${explicitPaths.length}, open=${openFiles.length}, diag=${diagnostics.length}, terminals=${terminals.length}, selection=${selectionMeta ? "yes" : "no"})`,
    );
    void this.sendSidebarRuns();
    this.startStream(client, runId, 0);
  }

  /** Cmd+K style inline edit: attach selection and run with a focused prompt. */
  async inlineEdit(instruction: string): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      this.notice("error", "workspace not ready; reload the window or open a folder");
      return;
    }
    const editor = editorContext(root);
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
      onEnd: () => void this.onStreamEnded(runId, null),
      onError: (err) => void this.onStreamEnded(runId, describeError(err)),
    });
    this.runStreams.set(runId, stream);
    this.onActiveChange.fire(this.isRunActive);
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
    const visible = this.runInConversation(runId);
    if (visible) {
      this.dispatch({ type: "runEvent", runId, event: ev });
      if (!this.replayPostHold.noteHeld(runId, { runId, event: ev })) {
        this.post({ type: "runEvent", runId, event: ev });
      } else if (this.replayPostHold.pending() >= SessionController.HELD_EVENT_BUFFER_MAX) {
        // 长回放：先交一批（不丢行），不把整条链的事件押在内存里。
        this.flushHeldRunEvents(this.replayPostHold.drain());
      }
      this.syncSubagentMirrors(runId);
    }

    switch (ev.kind) {
      case "approval":
        // 回放批次按住期间的审批一律不弹窗：那是历史日志里的旧请求，不是「现在在等」
        // （批次收尾时由 `sweepPendingApprovals` 统一核对仍然 pending 的那些）。
        if (!this.replayPostHold.holds(runId)) void this.onApprovalRequested(runId, ev.callId);
        break;
      case "planProposed":
        void this.showPlanNotification(runId);
        break;
      case "planResolved":
        if (ev.approved && ev.continuationRunId) {
          this.pendingContinuation = { planRunId: runId, runId: ev.continuationRunId };
          this.log.info(`run ${runId}: plan ${ev.edited ? "edited and " : ""}approved; continuation run ${ev.continuationRunId}`);
          const planRun = this.conversation.runs.find((r) => r.runId === runId);
          if (planRun && isTerminalStatus(planRun.status)) {
            this.pendingContinuation = null;
            void this.followContinuation(runId, ev.continuationRunId);
          }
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
          this.mode = nextMode;
          void this.memento.update(STATE_KEY_MODE, nextMode);
          this.post({ type: "modeChanged", mode: nextMode });
          if (ev.continuationRunId) {
            this.pendingContinuation = { planRunId: runId, runId: ev.continuationRunId };
            this.log.info(`run ${runId}: mode switch to ${ev.targetMode}; legacy continuation ${ev.continuationRunId}`);
          } else {
            this.log.info(`run ${runId}: mode switch to ${ev.targetMode}`);
          }
        } else {
          this.log.info(`run ${runId}: mode switch rejected`);
        }
        break;
      case "subagentStarted":
        this.logSubagentMirror(
          `event parent=${shortRunId(runId)} child=${shortRunId(ev.childRunId)} kind=${ev.subagentKind || "-"} task=${brief(ev.task, 48)}`,
        );
        this.attachSubagentMirror(runId, ev.childRunId, ev.task, ev.subagentKind, ev.timestampMs);
        break;
      case "subagentFinished":
        this.subagentStreams.get(ev.childRunId)?.cancel();
        this.subagentStreams.delete(ev.childRunId);
        break;
      case "status":
        if (isTerminalStatus(ev.status)) {
          this.finishRun(runId);
          // 父回合收口时把它的镜像子 run 按 daemon 的真实状态对一遍：`subagent_finished` 只盖父卡片
          // 上的行，镜像子 run 的状态只存在于它自己的流里，流断掉就没人收它（僵尸卡的成因）。
          void this.settleMirroredChildrenOf(runId);
        }
        break;
      case "error":
        this.log.warn(`run ${runId}: ${ev.code}: ${ev.message}`);
        break;
      case "metrics":
        this.publishUsage();
        break;
      case "checkpointRestored":
        this.log.info(`run ${runId}: checkpoint ${ev.checkpointId} was restored (undo ${ev.undoCheckpointId})`);
        break;
      case "unknown":
        this.log.info(`run ${runId}: event ${ev.seq} has payload '${ev.payloadName}' (rendered as a generic card)`);
        break;
      default:
        break;
    }
  }

  /**
   * Stream closed. If the run had not reached a terminal status and the close
   * was an error, try to reconnect and resume from the last sequence number
   * (StreamRun replays persisted events, so nothing is lost). Only when that
   * fails is the run marked failed locally.
   */
  private async onStreamEnded(runId: string, error: string | null): Promise<void> {
    this.runStreams.delete(runId);
    const run = this.conversation.runs.find((r) => r.runId === runId);
    const visible = this.runInConversation(runId);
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
      this.log.info(`run ${runId}: stream error (${error}); recovering connection`);
      const ok = await this.daemon.recoverConnection();
      if (this.disposed) return;
      if (ok && !this.runStreams.has(runId) && !isTerminalStatus(this.currentStatus(runId))) {
        try {
          const client = await this.daemon.ensureClient();
          this.log.info(`run ${runId}: reconnected; resuming from event ${run.lastSeq}`);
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

    if (visible) {
      this.dispatch({ type: "streamEnded", runId, error });
      // 先释放回放批次（会补一份快照）再发结束行，避免快照越过结束行落地。
      this.replayPostHold.finish(runId);
      this.post({ type: "streamEnded", runId, error });
    }
    if (error) this.log.error(`run ${runId}: stream error: ${error}`);
    if (!wasTerminal) {
      if (error !== null && isOversizedStreamMessageError(error)) {
        // The daemon can still be running: only this panel lost the stream because one frame
        // exceeded the gRPC receive limit. Marking the run failed here is what made the session look
        // "over". Keep it non-terminal and schedule a bounded resume from `lastSeq` (never 0).
        this.log.warn(`run ${runId}: oversized stream frame; scheduling resume from seq ${run?.lastSeq ?? 0}`);
        if (resumeAttempts === 0 && !this.disposed) {
          const afterSeq = run?.lastSeq ?? 0;
          this.streamResumeAttempts.set(runId, 1);
          setTimeout(() => {
            if (this.disposed || this.runStreams.has(runId)) return;
            if (isTerminalStatus(this.currentStatus(runId))) return;
            void this.daemon.ensureClient().then((client) => {
              this.startStream(client, runId, afterSeq);
            });
          }, OVERSIZED_RESUME_DELAY_MS);
        }
        void this.sendSidebarRuns();
        return;
      }
      // Stream closed without a terminal status: reducer marked the run failed; keep session semantics consistent.
      this.finishRun(runId);
    }
    void this.sendSidebarRuns();
  }

  private currentStatus(runId: string) {
    return this.conversation.runs.find((r) => r.runId === runId)?.status ?? "unknown";
  }

  private finishRun(runId: string): void {
    if (!this.runInConversation(runId)) {
      if (this.pendingContinuation?.planRunId === runId) this.pendingContinuation = null;
      this.autoAllow.delete(runId);
      this.onActiveChange.fire(this.isRunActive);
      this.publishUsage();
      return;
    }
    // Opening a past session replays every turn's terminal status. Anchor the next turn once — to
    // the History "Continue" target or the newest finished turn — instead of whichever turn's
    // stream happened to finish last (which would branch the next message off an older turn).
    if (
      this.conversation.runs.length > 0 &&
      this.conversation.runs.every((r) => r.replay && isTerminalStatus(r.status))
    ) {
      const parent =
        this.replayParentRunId ?? this.conversation.runs[this.conversation.runs.length - 1]?.runId ?? null;
      this.parentRunId = parent;
      void this.memento.update(STATE_KEY_PARENT, parent);
      this.post({ type: "session", parentRunId: parent });
      this.autoAllow.delete(runId);
      this.onActiveChange.fire(this.isRunActive);
      this.publishUsage();
      return;
    }
    // Chat semantics match the CLI: every finished turn (even failed) becomes the parent of the next one.
    const root = workspaceRoot();
    if (root && this.parentRunId === null) {
      this.toolStore = migrateSessionToolSelection(this.toolStore, root, DRAFT_SESSION_KEY, runId);
      void this.persistToolStore();
    }
    this.parentRunId = runId;
    void this.memento.update(STATE_KEY_PARENT, runId);
    this.post({ type: "session", parentRunId: runId });
    this.postToolSelection();
    this.autoAllow.delete(runId);
    this.onActiveChange.fire(this.isRunActive);
    this.publishUsage();
    // Plan approved: the daemon already created the continuation run; follow it as the next turn.
    const next = this.pendingContinuation;
    if (next && next.planRunId === runId) {
      this.pendingContinuation = null;
      void this.followContinuation(runId, next.runId);
    }
  }

  private finishPlanComposerMode(approved: boolean): void {
    if (approved) {
      this.modeBeforePlan = null;
      this.mode = "auto";
      void this.memento.update(STATE_KEY_MODE, "auto");
      this.post({ type: "modeChanged", mode: "auto" });
      return;
    }
    const restore = this.modeBeforePlan ?? "auto";
    this.modeBeforePlan = null;
    this.mode = restore;
    void this.memento.update(STATE_KEY_MODE, restore);
    this.post({ type: "modeChanged", mode: restore });
  }

  /** Stream the run that executes an approved plan; it appears as a new turn parented to the plan run. */
  private async followContinuation(planRunId: string, runId: string): Promise<void> {
    let client: DaemonClient;
    let summary: RunSummaryProto | null;
    try {
      client = await this.daemon.ensureClient();
      summary = await client.getRun(runId);
    } catch (e) {
      this.notice("error", `cannot follow the plan execution run ${runId}: ${describeError(e)}`);
      return;
    }
    const plan = this.conversation.runs.find((r) => r.runId === planRunId);
    const meta: RunMeta = {
      runId,
      prompt: summary?.user_prompt ?? "Execute the approved plan",
      parentRunId: planRunId,
      mode: modeFromProto(summary?.approval_mode),
      modelId: plan?.modelId ?? modelLabelFromProto(summary?.model),
      explicitPaths: plan?.explicitPaths ?? [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: Number(summary?.created_at_ms) || Date.now(),
      replay: false,
    };
    this.replayParentRunId = null;
    this.dispatch({ type: "runCreated", run: meta });
    this.post({ type: "runCreated", run: meta });
    this.startStream(client, runId, 0);
  }

  private runHasSpawnInFlight(run: ConversationState["runs"][number]): boolean {
    return run.items.some(
      (item) =>
        item.kind === "tool" &&
        isSpawnSubagentToolName(item.toolName) &&
        (item.state === "running" || item.state === "awaiting"),
    );
  }

  /** Timeline row for delegate UI — may lag daemon when SubagentStarted is dropped from the stream. */
  private ensureSubagentStartedOnParent(
    parentRunId: string,
    started: Extract<RunEvent, { kind: "subagentStarted" }>,
  ): void {
    if (!this.runInConversation(parentRunId)) return;
    const childRunId = started.childRunId.trim();
    if (!childRunId) return;
    const parent = this.conversation.runs.find((r) => r.runId === parentRunId);
    const hasRow = parent?.items.some(
      (item) =>
        item.kind === "subagent" &&
        (item.childRunId.trim() === childRunId || item.id === `sub-${childRunId}`),
    );
    if (hasRow) return;
    this.dispatch({ type: "runEvent", runId: parentRunId, event: started });
    this.post({ type: "runEvent", runId: parentRunId, event: started });
  }

  private subagentStartedEvent(
    childRunId: string,
    task: string,
    subagentKind: string,
    timestampMs?: number,
  ): Extract<RunEvent, { kind: "subagentStarted" }> {
    return {
      kind: "subagentStarted",
      seq: 0,
      timestampMs: timestampMs ?? Date.now(),
      childRunId,
      task,
      subagentKind,
    };
  }

  private attachSubagentMirror(
    parentRunId: string,
    childRunId: string,
    task: string,
    subagentKind: string,
    timestampMs?: number,
    source = "unknown",
    /** Status the parent's card / daemon summary already reports for this child; null when unknown. */
    childCardStatus: RunStatus | null = null,
  ): void {
    const id = childRunId.trim();
    if (!id) return;
    this.logSubagentMirror(
      `attach source=${source} parent=${shortRunId(parentRunId)} child=${shortRunId(id)} kind=${subagentKind || "-"} card=${childCardStatus ?? "-"}`,
    );
    const started = this.subagentStartedEvent(id, task, subagentKind, timestampMs);
    this.ensureSubagentStartedOnParent(parentRunId, started);
    this.watchSubagent(parentRunId, started, childCardStatus);
  }

  /** Ensure every known child id on this parent turn opens a mirror stream (idempotent). */
  private syncSubagentMirrors(parentRunId: string): void {
    const run = this.conversation.runs.find((r) => r.runId === parentRunId);
    if (!run) return;
    const watched = new Set<string>();
    for (const hint of collectSubagentWatchHints(run)) {
      watched.add(hint.childRunId);
      this.attachSubagentMirror(
        parentRunId,
        hint.childRunId,
        hint.task,
        hint.subagentKind,
        undefined,
        "hint",
        hint.status,
      );
    }
    for (const item of run.items) {
      if (item.kind !== "tool" || !isSpawnSubagentToolName(item.toolName)) continue;
      const fromOutput = parseSpawnSubagentOutput(item.output)?.trim() ?? "";
      if (!fromOutput || watched.has(fromOutput)) continue;
      watched.add(fromOutput);
      this.attachSubagentMirror(parentRunId, fromOutput, "", "", undefined, "spawn-output");
    }
    const spawnSummary = run.items
      .filter(
        (item): item is Extract<RunItem, { kind: "tool" }> =>
          item.kind === "tool" && isSpawnSubagentToolName(item.toolName),
      )
      .map((item) => {
        const child = parseSpawnSubagentOutput(item.output)?.trim() ?? "";
        const name = item.toolName.split(":").pop() ?? item.toolName;
        return `${name}=${item.state}${child ? `@${shortRunId(child)}` : ""}`;
      })
      .join(", ");
    const sessionChildren = this.conversation.runs.filter((r) => r.parentRunId === parentRunId).length;
    // 这条日志原来**每条 run event** 都打一次（一个 2.2 万事件的 run = 2.2 万行），而其中
    // `hints=0 spawns=[-]` 的绝大多数行什么都没说。只有镜像事实变了才记：既保住诊断价值，
    // 也不再刷爆 Extension Host 输出通道（那是界面卡顿的来源）。
    const mirrorFacts = `${watched.size}|${spawnSummary}|${sessionChildren}`;
    if (mirrorFacts !== this.subagentMirrorLastFacts) {
      this.subagentMirrorLastFacts = mirrorFacts;
      this.logSubagentMirror(
        `sync parent=${shortRunId(parentRunId)} hints=${watched.size} spawns=[${spawnSummary || "-"}] sessionChildren=${sessionChildren} lastSeq=${run.lastSeq}`,
      );
    }
    if (!this.runHasSpawnInFlight(run) || isTerminalStatus(run.status)) {
      this.ensureSubagentMirrorPoll();
      return;
    }
    for (const child of this.conversation.runs) {
      if (child.parentRunId !== parentRunId || child.parallel === true) continue;
      if (watched.has(child.runId)) continue;
      watched.add(child.runId);
      this.attachSubagentMirror(parentRunId, child.runId, child.prompt, "", undefined, "session-child", child.status);
    }
    void this.refreshSubagentMirrorsFromDaemon(parentRunId);
    this.ensureSubagentMirrorPoll();
  }

  private ensureSubagentMirrorPoll(): void {
    const needsPoll = this.conversation.runs.some(
      (run) => !isTerminalStatus(run.status) && this.runHasSpawnInFlight(run),
    );
    if (!needsPoll) {
      if (this.subagentMirrorPollTimer) {
        clearInterval(this.subagentMirrorPollTimer);
        this.subagentMirrorPollTimer = null;
      }
      return;
    }
    if (this.subagentMirrorPollTimer) return;
    this.subagentMirrorPollTimer = setInterval(() => void this.pollAllSubagentMirrors(), 2000);
  }

  private async refreshSubagentMirrorsFromDaemon(parentRunId: string): Promise<void> {
    const parent = this.conversation.runs.find((r) => r.runId === parentRunId);
    if (!parent) return;
    const ws = workspaceRoot();
    try {
      const client = await this.daemon.ensureClient();
      const summaries = await client.listRuns(SUBAGENT_MIRROR_LIST_LIMIT, true);
      const children = summaries
        .filter((s) => (s.parent_run_id || "") === parentRunId)
        .filter((s) => !ws || !s.workspace_root || sameWorkspace(s.workspace_root, ws))
        .sort(
          (a, b) =>
            (Number(a.created_at_ms) || 0) - (Number(b.created_at_ms) || 0) ||
            a.run_id.localeCompare(b.run_id),
        );
      this.logSubagentMirror(
        `listRuns parent=${shortRunId(parentRunId)} total=${summaries.length} matched=${children.length}`,
      );
      for (const summary of children) {
        const childRunId = summary.run_id?.trim() ?? "";
        if (!childRunId) continue;
        this.attachSubagentMirror(
          parentRunId,
          childRunId,
          summary.user_prompt ?? "",
          "",
          Number(summary.created_at_ms) || undefined,
          "listRuns",
          runStatusFromProto(summary.status),
        );
      }
      if (children.length === 0 && this.runHasSpawnInFlight(parent)) {
        this.scanParentSubagentEvents(parentRunId);
      }
    } catch (e) {
      this.logSubagentMirror(`listRuns failed parent=${shortRunId(parentRunId)}: ${describeError(e)}`);
    }
  }

  /** Replay persisted parent events — recovers `subagent_started` missed on the live stream. */
  private scanParentSubagentEvents(parentRunId: string): void {
    if (this.subagentScanStreams.has(parentRunId)) return;
    const parent = this.conversation.runs.find((r) => r.runId === parentRunId);
    if (!parent || isTerminalStatus(parent.status)) return;
    const targetSeq = parent.lastSeq;
    this.logSubagentMirror(`replay-scan start parent=${shortRunId(parentRunId)} through seq=${targetSeq}`);
    void this.daemon
      .ensureClient()
      .then((client) => {
        let found = 0;
        const stream = client.streamRun(parentRunId, 0, {
          onEvent: (raw) => {
            const ev = normalizeRunEvent(raw);
            if (ev?.kind === "subagentStarted") {
              found += 1;
              this.attachSubagentMirror(
                parentRunId,
                ev.childRunId,
                ev.task,
                ev.subagentKind,
                ev.timestampMs,
                "replay-scan",
              );
            }
            const seq = Number(raw.event_seq) || 0;
            if (seq >= targetSeq && targetSeq > 0) {
              stream.cancel();
              this.subagentScanStreams.delete(parentRunId);
              this.logSubagentMirror(
                `replay-scan done parent=${shortRunId(parentRunId)} found=${found} lastSeq=${seq}`,
              );
            }
          },
          onEnd: () => {
            this.subagentScanStreams.delete(parentRunId);
            this.logSubagentMirror(`replay-scan end parent=${shortRunId(parentRunId)} found=${found}`);
          },
          onError: (err) => {
            this.subagentScanStreams.delete(parentRunId);
            this.logSubagentMirror(
              `replay-scan error parent=${shortRunId(parentRunId)}: ${describeError(err)}`,
            );
          },
        });
        this.subagentScanStreams.set(parentRunId, stream);
      })
      .catch((e) => {
        this.logSubagentMirror(`replay-scan open failed parent=${shortRunId(parentRunId)}: ${describeError(e)}`);
      });
  }

  private async pollAllSubagentMirrors(): Promise<void> {
    if (this.disposed || this.subagentMirrorPollInFlight) return;
    this.subagentMirrorPollInFlight = true;
    try {
      const parents = this.conversation.runs.filter(
        (run) => !isTerminalStatus(run.status) && this.runHasSpawnInFlight(run),
      );
      if (parents.length === 0) return;
      this.logSubagentMirror(`poll tick parents=${parents.map((r) => shortRunId(r.runId)).join(",")}`);
      await Promise.all(parents.map((run) => this.refreshSubagentMirrorsFromDaemon(run.runId)));
    } finally {
      this.subagentMirrorPollInFlight = false;
      this.ensureSubagentMirrorPoll();
    }
  }

  private logSubagentMirror(message: string): void {
    this.log.info(`[subagent-mirror] ${message}`);
  }

  /**
   * Mirror a delegated child run into the parent conversation for inline delegate stream rows.
   *
   * `childCardStatus` is the status the parent's card already reports for this child. Seeding the
   * row with the guess「executing」is what made a session that ended long ago still read「运行中」
   * (spinner on the delegate card,「N 个运行中」on the composer) — see `mirroredChildSeedStatus`.
   */
  private watchSubagent(
    parentRunId: string,
    started: Extract<RunEvent, { kind: "subagentStarted" }>,
    childCardStatus: RunStatus | null = null,
  ): void {
    const childRunId = started.childRunId.trim();
    if (!childRunId) return;
    const backoffUntil = this.subagentStreamBackoffUntil.get(childRunId);
    if (backoffUntil !== undefined && Date.now() < backoffUntil) {
      // 打不开就说打不开：卡片必须能退到有据可依的状态，而不是继续转圈假装在跟踪。
      if (this.mirrorRunIsLive(childRunId)) this.postMirrorHealth(childRunId, true);
      return;
    }
    this.ensureSubagentStartedOnParent(parentRunId, started);

    const existingStream = this.subagentStreams.get(childRunId);
    const mirrored = this.conversation.runs.find((r) => r.runId === childRunId);
    if (existingStream) {
      const hasTimeline = (mirrored?.items.length ?? 0) > 0 || (mirrored !== undefined && isTerminalStatus(mirrored.status));
      if (hasTimeline) {
        this.postMirrorHealth(childRunId, false);
        return;
      }
      existingStream.cancel();
      this.subagentStreams.delete(childRunId);
    }

    const parent = this.conversation.runs.find((r) => r.runId === parentRunId);
    const task = started.task.trim();
    const meta: RunMeta = {
      runId: childRunId,
      prompt: task ? subtaskModalPrompt(task) : "sub-agent",
      parentRunId,
      // 行来自 `subagentStarted`（事件不带 RunKind）：这一行必然是被委派的子 run。
      subagent: true,
      mode: parent?.mode ?? null,
      modelId: parent?.modelId ?? null,
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: Date.now(),
      replay: false,
    };

    const seedStatus = mirroredChildSeedStatus(childCardStatus);
    if (!this.runInConversation(childRunId)) {
      this.dispatch({ type: "runCreated", run: meta, status: seedStatus });
      this.post({ type: "runCreated", run: meta, status: seedStatus });
      this.logSubagentMirror(
        `runCreated child=${shortRunId(childRunId)} parent=${shortRunId(parentRunId)} seed=${seedStatus}`,
      );
    } else if (mirrored && mirrored.parentRunId !== parentRunId) {
      this.logSubagentMirror(
        `child ${shortRunId(childRunId)} already in session with parent=${mirrored.parentRunId ?? "-"} (expected ${shortRunId(parentRunId)})`,
      );
    }
    // 行先于终态建成（spawn 输出早于 `subagent_finished` 落盘）时，卡片已知的终态就是事实：照实改写。
    if (mirrored && !isTerminalStatus(mirrored.status) && isTerminalStatus(seedStatus)) {
      this.applyMirrorRunTerminal(childRunId, seedStatus);
    }

    void this.daemon
      .ensureClient()
      .then((client) => {
        this.logSubagentMirror(`stream open child=${shortRunId(childRunId)}`);
        this.clearMirrorBackoff(childRunId);
        const stream = client.streamRun(childRunId, 0, {
          onEvent: (raw) => {
            const ev = normalizeRunEvent(raw);
            if (!ev) return;
            // 有帧到达才算这条镜像流可靠：尝试预算只在真实投递后归还。
            this.subagentStreamAttempts.delete(childRunId);
            if (ev.kind === "approval") {
              void this.onSubagentApproval(parentRunId, childRunId, ev.callId, ev.toolName, ev.argumentsJson, ev.reason);
            }
            if (this.runInConversation(childRunId)) {
              this.dispatch({ type: "runEvent", runId: childRunId, event: ev });
              this.post({ type: "runEvent", runId: childRunId, event: ev });
            }
            if (ev.kind === "subagentStarted") {
              this.watchSubagent(childRunId, ev);
            } else if (ev.kind === "subagentFinished") {
              this.subagentStreams.get(ev.childRunId)?.cancel();
              this.subagentStreams.delete(ev.childRunId);
            } else if (ev.kind === "status" && isTerminalStatus(ev.status)) {
              this.subagentStreams.get(childRunId)?.cancel();
              this.subagentStreams.delete(childRunId);
              this.clearMirrorBackoff(childRunId);
            }
          },
          onEnd: () => {
            this.subagentStreams.delete(childRunId);
            // 流正常收了但没送终态（daemon 只回放完历史就关流）：占位态不能就此留着。
            if (this.mirrorRunIsLive(childRunId)) {
              this.onSubagentMirrorBroken(parentRunId, childRunId, "stream ended without a terminal status");
            }
          },
          onError: (err) => {
            this.subagentStreams.delete(childRunId);
            this.onSubagentMirrorBroken(parentRunId, childRunId, `stream error: ${describeError(err)}`);
          },
        });
        this.subagentStreams.set(childRunId, stream);
      })
      .catch((e) => {
        this.onSubagentMirrorBroken(parentRunId, childRunId, `stream open failed: ${describeError(e)}`);
      });
  }

  /**
   * A child mirror stream could not be (re)established. Ask the daemon for the child's own status
   * first — a terminal answer is the only honest way to end the row — and only then admit the gap
   * to the UI and schedule a bounded retry.
   */
  private onSubagentMirrorBroken(parentRunId: string, childRunId: string, why: string): void {
    this.logSubagentMirror(`child=${shortRunId(childRunId)} ${why}`);
    void this.settleMirrorFromDaemon(childRunId).then((terminal) => {
      if (terminal || this.disposed) return;
      if (this.mirrorRunIsLive(childRunId)) this.postMirrorHealth(childRunId, true);
      this.scheduleSubagentMirrorRetry(parentRunId, childRunId);
    });
  }

  /** Apply the daemon's own status for a mirrored child; true when that status was terminal. */
  private async settleMirrorFromDaemon(childRunId: string): Promise<boolean> {
    try {
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(childRunId);
      const status = runStatusFromProto(summary?.status);
      if (!isTerminalStatus(status)) return false;
      this.logSubagentMirror(`child=${shortRunId(childRunId)} settled from daemon: ${status}`);
      this.clearMirrorBackoff(childRunId);
      this.applyMirrorRunTerminal(childRunId, status);
      return true;
    } catch (e) {
      this.logSubagentMirror(`child=${shortRunId(childRunId)} status sync failed: ${describeError(e)}`);
      return false;
    }
  }

  private scheduleSubagentMirrorRetry(parentRunId: string, childRunId: string): void {
    const attempts = (this.subagentStreamAttempts.get(childRunId) ?? 0) + 1;
    this.subagentStreamAttempts.set(childRunId, attempts);
    this.subagentStreamBackoffUntil.set(childRunId, Date.now() + SUBAGENT_MIRROR_BACKOFF_MS);
    if (attempts > SUBAGENT_MIRROR_MAX_ATTEMPTS || this.subagentStreamRetryTimers.has(childRunId)) return;
    const timer = setTimeout(() => {
      this.subagentStreamRetryTimers.delete(childRunId);
      if (this.disposed) return;
      const row = this.conversation.runs.find((r) => r.runId === childRunId);
      this.attachSubagentMirror(parentRunId, childRunId, row?.prompt ?? "", "", undefined, "retry");
    }, SUBAGENT_MIRROR_RETRY_MS);
    this.subagentStreamRetryTimers.set(childRunId, timer);
  }

  /**
   * 父回合结束时收口它的镜像子 run。daemon 说终态就落终态；还在跑（detached 子代理比父回合活得久）
   * 就留给它自己的镜像流继续跟。
   */
  private async settleMirroredChildrenOf(parentRunId: string): Promise<void> {
    const children = this.conversation.runs.filter(
      (r) => r.parentRunId === parentRunId && !isTerminalStatus(r.status),
    );
    for (const child of children) await this.settleMirrorFromDaemon(child.runId);
  }

  /**
   * Backoff + health reset: the mirror path is proven reachable again. The attempt budget survives
   * (only a stream that actually delivers events earns it back — see the mirror `onEvent`), so a
   * stream that opens and immediately dies still runs out after `SUBAGENT_MIRROR_MAX_ATTEMPTS`.
   */
  private clearMirrorBackoff(childRunId: string): void {
    const timer = this.subagentStreamRetryTimers.get(childRunId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.subagentStreamRetryTimers.delete(childRunId);
    }
    if (this.subagentStreamBackoffUntil.delete(childRunId)) this.postMirrorHealth(childRunId, false);
  }

  /** Only the flips are posted; the webview reduces them into `RunView.mirrorDesynced`. */
  private postMirrorHealth(childRunId: string, desynced: boolean): void {
    if (this.subagentMirrorHealthPosted.get(childRunId) === desynced) return;
    this.subagentMirrorHealthPosted.set(childRunId, desynced);
    if (!this.runInConversation(childRunId)) return;
    this.dispatch({ type: "subagentMirrorHealth", runId: childRunId, desynced });
    this.post({ type: "subagentMirrorHealth", runId: childRunId, desynced });
  }

  /** True while the mirrored row exists and is not terminal — losing its stream matters then. */
  private mirrorRunIsLive(childRunId: string): boolean {
    const run = this.conversation.runs.find((r) => r.runId === childRunId);
    return run !== undefined && !isTerminalStatus(run.status);
  }

  /**
   * 子 run 的终态只能改写它自己那一行：`applyRunTerminal` 会顺手把会话锚点挪到这条 run（那是主回合
   * 的语义，对镜像子 run 会把下一条消息挂到子代理上）。这里发 `seq: 0`，走 reducer 的幂等闸门 ——
   * 非终态事件永远拉不回终态，而子 run 自己的重放还能把时间线补齐。
   */
  private applyMirrorRunTerminal(childRunId: string, status: RunStatus): void {
    const run = this.conversation.runs.find((r) => r.runId === childRunId);
    if (!run || isTerminalStatus(run.status)) return;
    const ev: RunEvent = { kind: "status", status, seq: 0, timestampMs: Date.now() };
    this.dispatch({ type: "runEvent", runId: childRunId, event: ev });
    this.post({ type: "runEvent", runId: childRunId, event: ev });
    this.onActiveChange.fire(this.isRunActive);
  }

  private async onSubagentApproval(parentRunId: string, childRunId: string, callId: string, toolName: string, argumentsJson: string, reason: string): Promise<void> {
    if (this.overlayActive(childRunId)) return;
    let approved: boolean;
    if (this.autoAllow.has(parentRunId)) {
      approved = true;
    } else {
      const summary = summarizeArgs(toolName, argumentsJson);
      const pick = await vscode.window.showWarningMessage(
        `Nerve sub-agent ${childRunId.slice(0, 8)}: ${toolShortName(toolName)} wants to run${summary ? ` — ${summary}` : ""}${reason ? `\nReason: ${reason}` : ""}`,
        "Allow",
        "Deny",
      );
      if (pick === undefined) return;
      approved = pick === "Allow";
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
        this.postSubagentDetail(true);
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
        this.postSubagentDetail(true);
      } else {
        this.applyRunTerminal(runId, "cancelled");
      }
      this.notice("error", `cancel failed (marked cancelled locally): ${describeError(e)}`);
    }
  }

  /** 无活跃 StreamRun 时 CancelRun 不会推事件；用终态 status 事件同步 reducer / UI。 */
  private applyRunTerminal(runId: string, status: RunStatus): void {
    const terminal = isTerminalStatus(status) ? status : "cancelled";
    const run = this.conversation.runs.find((r) => r.runId === runId);
    if (!run || isTerminalStatus(run.status)) {
      this.onActiveChange.fire(this.isRunActive);
      return;
    }
    const ev: RunEvent = {
      kind: "status",
      status: terminal,
      seq: run.lastSeq + 1_000_000,
      timestampMs: Date.now(),
    };
    this.dispatch({ type: "runEvent", runId, event: ev });
    this.post({ type: "runEvent", runId, event: ev });
    this.finishRun(runId);
    this.replayPostHold.finish(runId);
    this.onActiveChange.fire(this.isRunActive);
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
    const ok = await this.daemon.recoverConnection();
    this.post({ type: "connection", connection: this.daemon.connection });
    if (!ok) {
      this.notice("error", `daemon still unreachable: ${this.daemon.connection.detail ?? "no details"}`);
      return;
    }
    await this.refreshModelCatalog();
    await this.refreshConnectors();
    this.modelId = this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
    await this.syncActiveSessionAfterReconnect();
  }

  /** After daemon reconnect/restart, sync non-terminal runs from the DB and resume streams. */
  async syncActiveSessionAfterReconnect(): Promise<void> {
    if (this.disposed) return;
    if (!this.sessionSyncInFlight) {
      this.sessionSyncInFlight = this.doSyncActiveSessionAfterReconnect().finally(() => {
        this.sessionSyncInFlight = null;
      });
    }
    return this.sessionSyncInFlight;
  }

  private async doSyncActiveSessionAfterReconnect(): Promise<void> {
    const conversation = this.conversation;
    if (normalizeConversationState(conversation).runs.length === 0) return;
    try {
      const client = await this.daemon.ensureClient();
      await this.ensureStreamsForConversation(client, conversation);
    } catch (e) {
      this.log.warn(`post-reconnect run sync failed: ${describeError(e)}`);
    }
  }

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

  private async setModel(modelId: string, publish = true): Promise<void> {
    const resolved = this.resolveModelId(modelId);
    if (resolved !== modelId) {
      this.notice("error", `unknown model '${modelId}'; falling back to '${resolved || "daemon default"}'`);
    }
    if (resolved === this.modelId) return;
    this.modelId = resolved;
    await this.memento.update(STATE_KEY_MODEL, resolved);
    this.post({ type: "modelSelected", modelId: resolved });
    if (publish) this.publishComposerState();
  }

  /** 把本窗口的输入框状态发布给 Agent（mode / 工具面 / 沙箱 / 记忆档位 / 模型）。 */
  private publishComposerState(): void {
    publishCodeComposerState(workspaceRoot(), {
      mode: this.mode,
      toolSurface: this.toolSurface,
      sandboxScope: this.sandboxScope,
      memoryPolicy: this.memoryPolicy,
      modelId: this.modelId,
    });
  }

  /**
   * Agent 改的输入框状态；只应用与本地不同的字段，并把 frame 补上（reducer 会跟随）。
   * 没有「本窗口更新」的概念 —— 同机、两个宿主，谁后写谁生效。
   */
  applyBridgedComposerState(): void {
    const root = workspaceRoot();
    if (!root) return;
    const remote = readBridgedComposerState(root);
    if (remote === null) return;
    if (remote.mode !== undefined && remote.mode !== this.mode) {
      this.mode = remote.mode;
      void this.memento.update(STATE_KEY_MODE, this.mode);
      this.post({ type: "modeChanged", mode: this.mode });
      if ((this.mode === "plan" || this.mode === "readonly") && this.sandboxScope !== "read_only") {
        // 与 `setMode` 同一套语义：plan/readonly 在 UI 上就是只读。
        this.sandboxScope = "read_only";
        void this.memento.update(STATE_KEY_SANDBOX, this.sandboxScope);
        this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
      }
    }
    if (remote.sandboxScope !== undefined && remote.sandboxScope !== this.sandboxScope) {
      this.sandboxScope = remote.sandboxScope;
      void this.memento.update(STATE_KEY_SANDBOX, this.sandboxScope);
      this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
    }
    if (remote.memoryPolicy !== undefined && remote.memoryPolicy !== this.memoryPolicy) {
      this.memoryPolicy = remote.memoryPolicy;
      void this.memento.update(STATE_KEY_MEMORY, this.memoryPolicy);
      this.post({ type: "memoryPolicyChanged", memoryPolicy: this.memoryPolicy });
    }
    if (remote.toolSurface !== undefined && remote.toolSurface !== this.toolSurface) {
      this.toolSurface = remote.toolSurface;
      void this.memento.update(STATE_KEY_TOOL_SURFACE, this.toolSurface);
      this.post({ type: "toolSurfaceChanged", toolSurface: this.toolSurface });
    }
    if (remote.modelId !== undefined && remote.modelId !== this.modelId) {
      // `publish: false` —— 刚采纳的值不该立刻带着更新的时间戳回写，否则两个宿主会多绕一圈。
      void this.setModel(remote.modelId, false);
    }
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
    const key = `${runId}:${callId}`;
    if (this.notifiedApprovals.has(key)) return;
    this.notifiedApprovals.add(key);
    void this.showApprovalNotification(runId, pending.approval);
  }

  /** 回放批次收尾后核对：仍然 pending 的审批才弹通知，已关掉的顺手清掉去重记录。 */
  private sweepPendingApprovals(): void {
    const pending = pendingApprovals(this.conversation);
    const live = new Set(pending.map((p) => `${p.runId}:${p.approval.callId}`));
    for (const key of this.notifiedApprovals) if (!live.has(key)) this.notifiedApprovals.delete(key);
    for (const p of pending) void this.onApprovalRequested(p.runId, p.approval.callId);
  }

  private async showApprovalNotification(runId: string, approval: ApprovalInfo): Promise<void> {
    const summary = summarizeArgs(approval.toolName, approval.argumentsJson);
    const title = `Nerve: ${toolShortName(approval.toolName)} wants to run${summary ? ` — ${summary}` : ""}`;
    const detail = approval.reason ? `Reason: ${approval.reason}` : undefined;
    const pick = await vscode.window.showInformationMessage(
      detail ? `${title}\n${detail}` : title,
      "Allow",
      "Deny",
      "Allow all (this run)",
      "Open panel",
    );
    if (pick === undefined) return;
    if (pick === "Open panel") {
      await vscode.commands.executeCommand("nerve.openChat");
      return;
    }
    const stillPending = pendingApprovals(this.conversation).some((p) => p.runId === runId && p.approval.callId === approval.callId);
    if (!stillPending) {
      void vscode.window.showInformationMessage("Nerve: this approval was already handled.");
      return;
    }
    const choice: ApprovalChoice = pick === "Allow" ? "allow" : pick === "Deny" ? "deny" : "allowAll";
    await this.approve(runId, approval.callId, choice, "notification");
  }

  async approve(
    runId: string,
    callId: string,
    choice: ApprovalChoice,
    source: DecisionSource,
    editedArgumentsJson?: string,
  ): Promise<void> {
    const approved = choice !== "deny";
    if (choice === "allowAll") this.autoAllow.add(runId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(runId, callId, approved, "", editedArgumentsJson ?? "");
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
    this.notifiedApprovals.delete(`${runId}:${callId}`);
    this.log.info(`run ${runId} call ${callId}: ${decision} (${source})`);
  }

  // ---------------------------------------------------------------------
  // Plan mode
  // ---------------------------------------------------------------------

  private async showPlanNotification(runId: string): Promise<void> {
    if (this.poster) return; // panel visible: the card has the buttons
    const pending = pendingPlans(this.conversation).find((p) => p.runId === runId);
    if (!pending) return;
    const pick = await vscode.window.showInformationMessage("Nerve: the agent proposed a plan and is waiting for your decision.", "Open panel", "Reject");
    if (pick === "Open panel") {
      await vscode.commands.executeCommand("nerve.openChat");
    } else if (pick === "Reject") {
      await this.approvePlan(runId, pending.plan.callId, "reject", "");
    }
  }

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

  /** Answer a `PlanProposed`: approve as-is, approve the edited text, or reject (run ends CANCELLED). */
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

  // ---------------------------------------------------------------------
  // Sessions & history
  // ---------------------------------------------------------------------

  /**
   * 整对话快照：**每一份**都带 `sessionView`。
   *
   * 这是桌面宿主的不变量（`messages.ts:239` 的注释）：视图永远随 init/snapshot 下发，且永远
   * 描述该消息的 `conversation`。`phase` 由 `session-view-frame.ts` 按「行是否已经落地」判定，
   * 所以打开会话时是 `loading`、回放批次落定后才可能是 `ready` —— 不会出现「可信但空」。
   */
  private sessionSnapshotMessage() {
    return {
      type: "snapshot" as const,
      conversation: this.conversation,
      parentRunId: this.parentRunId,
      sessionView: sessionViewForConversation(this.conversation, {
        replayInFlight: this.replayPostHold.active,
      }),
    };
  }

  newSession(): void {
    this.detachConversation();
    this.replayParentRunId = null;
    this.parentRunId = null;
    void this.memento.update(STATE_KEY_PARENT, null);
    this.post({ ...this.sessionSnapshotMessage(), forceSessionReset: true });
    this.postToolSelection();
    this.publishUsage();
    this.onActiveChange.fire(this.isRunActive);
    void this.sendSidebarRuns();
  }

  async continueFrom(runId: string): Promise<void> {
    // Show the session the chosen turn belongs to (root → newest) instead of a blank panel, and
    // anchor the next turn to `runId`.
    await this.replaySession(runId, runId);
  }

  /** Resume after tool/turn budget without clearing the visible conversation. */
  async resumeBudget(runId: string): Promise<void> {
    this.parentRunId = runId;
    await this.memento.update(STATE_KEY_PARENT, runId);
    await this.send("continue", this.mode, this.modelId, {
      attachActiveFile: false,
      attachSelection: false,
    });
  }

  /** Continue Working: budget pause or full StreamRun replay after stream loss. */
  async resumeRun(runId: string): Promise<void> {
    const local = this.conversation.runs.find((r) => r.runId === runId);
    if (!local) {
      this.notice("error", "This task is not in the current session");
      return;
    }
    const budgetPaused =
      local.status === "completed" && local.items.some((i) => i.kind === "budgetLimit");
    if (budgetPaused) {
      await this.resumeBudget(runId);
      return;
    }
    const userStopped =
      local.status === "cancelled" &&
      local.items.some(
        (i) =>
          i.kind === "tool" ||
          i.kind === "assistant" ||
          i.kind === "reasoning" ||
          i.kind === "approval" ||
          i.kind === "plan",
      );
    if (userStopped) {
      await this.resumeBudget(runId);
      return;
    }
    try {
      const ok = await this.daemon.recoverConnection();
      if (!ok) {
        this.notice("error", "Could not restore the connection — try again");
        return;
      }
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(runId);
      if (!summary) {
        this.notice("error", "The engine has no record of this task");
        return;
      }
      const dbStatus = runStatusFromProto(summary.status);
      if (isTerminalStatus(dbStatus)) {
        this.notice("error", "This task already finished and cannot be resumed");
        return;
      }
      const idx = this.conversation.runs.findIndex((r) => r.runId === runId);
      this.parentRunId = idx > 0 ? (this.conversation.runs[idx - 1]?.runId ?? null) : null;
      await this.memento.update(STATE_KEY_PARENT, this.parentRunId);
      this.post({ type: "session", parentRunId: this.parentRunId });
      this.streamResumeAttempts.delete(runId);
      this.dispatch({ type: "runPrepareReplay", runId, status: dbStatus });
      this.post({ type: "runPrepareReplay", runId, status: dbStatus });
      if (!this.runStreams.has(runId)) {
        this.startStream(client, runId, 0);
      }
    } catch (e) {
      this.notice("error", `Could not resume the task: ${describeError(e)}`);
    }
  }

  private dismissedTaskKeys(): Set<string> {
    return new Set(this.memento.get<string[]>(STATE_KEY_DISMISSED) ?? []);
  }

  private async fetchSidebarRunEntries(): Promise<RunListEntry[]> {
    const client = await this.daemon.ensureClient();
    const runs = await listSidebarRunsForWorkspace(
      client,
      this.settings.historyLimit,
      this.dismissedTaskKeys(),
      workspaceRoot(),
    );
    return applyCustomTaskTitles(runs, readDesktopTaskTitles());
  }

  async sendSidebarRuns(): Promise<void> {
    try {
      const runs = await this.fetchSidebarRunEntries();
      this.post({ type: "sidebarRuns", runs, error: null });
    } catch (e) {
      this.post({ type: "sidebarRuns", runs: [], error: describeError(e) });
    }
  }

  async dismissSidebarRun(workspaceRoot: string, sessionRootRunId: string): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      await client.deleteSession(workspaceRoot, sessionRootRunId);
      const key = sessionTaskKey({ workspaceRoot, runId: sessionRootRunId });
      const dismissed = [...this.dismissedTaskKeys(), key];
      await this.memento.update(STATE_KEY_DISMISSED, dismissed);
      const active =
        this.parentRunId === sessionRootRunId ||
        normalizeConversationState(this.conversation).runs.some((r) => r.runId === sessionRootRunId);
      if (active) this.newSession();
      else await this.sendSidebarRuns();
    } catch (e) {
      this.notice("error", describeError(e));
    }
  }

  async sendHistory(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const root = workspaceRoot();
      // 窗口按**会话**计（同 `sidebarRuns` 与时间线 loader，以及 Agent 的 `listRuns(0, false, true)`）：
      // 缺 `by_session` 时 limit 数的是 run，同一会话的续跑段会把窗口占满、把别的会话挤出去。
      const runs = await client.listRuns(this.settings.historyLimit, false, true);
      const filtered = runs.filter((r) => root === null || sameRoot(r.workspace_root, root)).map(toHistoryRun);
      this.post({ type: "history", runs: filtered });
    } catch (e) {
      this.notice("error", `history unavailable: ${describeError(e)}`);
    }
  }

  async shareSession(): Promise<void> {
    if (this.conversation.runs.length === 0) {
      this.post({ type: "shareLink", url: null, error: "nothing to share" });
      return;
    }
    const snapshot = buildSessionShareSnapshot(this.conversation, { workspaceName: workspaceName() });
    if (!snapshot) {
      this.post({ type: "shareLink", url: null, error: "nothing to share" });
      return;
    }
    try {
      const html = renderShareHtml(snapshot, this.conversation);
      const root = workspaceRoot();
      const defaultUri = vscode.Uri.file(path.join(root ?? os.homedir(), sessionShareFilename(snapshot.title)));
      const target = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { HTML: ["html"] },
        saveLabel: "Share",
      });
      if (!target) {
        this.post({ type: "shareLink", url: null, error: null });
        return;
      }
      await fs.writeFile(target.fsPath, html, "utf8");
      await vscode.env.clipboard.writeText(target.fsPath);
      await vscode.env.openExternal(target);
      this.notice("info", `Session shared: ${path.basename(target.fsPath)}`);
      this.post({ type: "shareLink", url: target.fsPath, error: null });
    } catch (e) {
      this.post({ type: "shareLink", url: null, error: describeError(e) });
    }
  }

  /**
   * Open a past session from any run in it (a sidebar row's `runId` is the session root).
   * Thin wrapper so the webview / desktop handoff entry points stay unchanged.
   */
  async replay(runId: string): Promise<void> {
    await this.replaySession(runId);
  }

  /**
   * Load a whole session: rebuild the `parent_run_id` chain (root → newest turn) as timeline
   * skeletons, then `StreamRun` every turn from seq 0. The daemon answers each stream with the
   * persisted `run_events` first and live events after, so all turns — including the terminal
   * `FilesChanged{is_summary}` event that fills `run.changes` — append through one path.
   * `continueAnchorRunId` anchors the next turn to a specific finished turn (History "Continue");
   * otherwise the newest finished turn is used, matching simply opening the session.
   */
  async replaySession(anchorRunId: string, continueAnchorRunId?: string): Promise<void> {
    let client: DaemonClient;
    let chain: RunSummaryProto[];
    try {
      client = await this.daemon.ensureClient();
      chain = await this.resolveSessionChain(client, anchorRunId);
    } catch (e) {
      this.notice("error", describeError(e));
      return;
    }
    if (chain.length === 0) {
      this.notice("error", `run ${anchorRunId} not found`);
      return;
    }

    const anchorParent = continueAnchorRunId ?? newestFinishedRunId(chain);

    this.detachConversation();
    for (const summary of chain) {
      const status = runStatusFromProto(summary.status);
      // Seed the daemon status with the row so a finished turn does not read as running while its
      // events replay (the composer would otherwise stay blocked on "a run is still in progress").
      this.dispatch({ type: "runCreated", run: runMetaFromSummary(summary, isTerminalStatus(status)), status });
      this.sessionRunIds.add(summary.run_id);
    }
    this.replayParentRunId = anchorParent;
    this.parentRunId = anchorParent;
    await this.memento.update(STATE_KEY_PARENT, this.parentRunId);
    this.post(this.sessionSnapshotMessage());
    this.postToolSelection();
    this.onActiveChange.fire(this.isRunActive);
    await this.sendSidebarRuns();
    const immediate = this.immediateReplayIds(chain);
    const immediateSet = new Set(immediate);
    const deferred = chain.map((s) => s.run_id).filter((id) => !immediateSet.has(id));
    this.deferredRunIds = deferred.length > 0 ? deferred : null;
    this.postHistoryDeferred();
    // 回放批次：整链的历史行按住不发，最后由快照一次性补齐（见 `replay-post-hold.ts`）。
    this.replayPostHold.hold(immediate);
    for (const runId of immediate) this.startStream(client, runId, 0);
  }

  /**
   * 立即回放的轮次：所有还没结束的（总线事件没有订阅者就丢，必须马上订）加最新的
   * `conversationImmediateTurns` 个已结束轮次；其余留给懒加载。判定本身在
   * `session-replay-window.ts`（纯函数，单测钉住）。
   */
  private immediateReplayIds(chain: readonly RunSummaryProto[]): string[] {
    return immediateReplayRunIds(chain, {
      lazy: this.lazyHistoryEnabled(),
      immediateTurns: this.immediateHistoryTurns(),
    });
  }

  /** 打开会话时立即回放的**已结束**轮数（Agent 设置 → 对话 → 显示；缺省 1，上限 8）。 */
  private immediateHistoryTurns(): number {
    const DEFAULT_IMMEDIATE_TURNS = 1;
    const raw = this.uiPrefs.conversationImmediateTurns;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_IMMEDIATE_TURNS;
    return Math.min(8, Math.max(1, Math.round(raw)));
  }

  /** 懒加载历史缺省开，与 Agent 窗口同义：只有显式 `false` 才走「整条链一次全放」的老路径。 */
  private lazyHistoryEnabled(): boolean {
    return this.uiPrefs.conversationLazyHistory !== false;
  }

  /**
   * 告诉渲染端哪些轮次是**被推迟、还没要**的，而不是**正在路上**的。
   *
   * 两者在投影里长得一模一样（`replay` 且 `lastSeq === 0`），而滚动保持、骨架行的转圈提示都不能
   * 去等一份没人请求过的历史。清单归宿主所有，每次变化整体重发，渲染端整体替换。
   */
  private postHistoryDeferred(): void {
    this.post({ type: "historyDeferred", runIds: [...(this.deferredRunIds ?? [])] });
  }

  private clearDeferredRuns(): void {
    if (this.deferredRunIds === null) return;
    this.deferredRunIds = null;
    this.postHistoryDeferred();
  }

  /**
   * 滚到顶部时成批补历史 —— 与 Agent 主窗口（main/session.ts 的 `loadOlderTurns`）同义：
   * 从延迟清单**尾部**取（清单是链序，尾部 = 紧挨已加载区块上方的那几轮），一次 2 轮，
   * 剩下的等下一次触顶再要。渲染端（`useConversationScroll` 的 `onReachTop`）已带手势门槛
   * 与限频，这里不做去抖。
   */
  private loadOlderTurns(): void {
    const deferred = this.deferredRunIds;
    if (!deferred || deferred.length === 0) return;
    const batch = deferred.splice(Math.max(0, deferred.length - 2), 2);
    if (deferred.length === 0) this.deferredRunIds = null;
    this.postHistoryDeferred();
    for (const runId of batch) this.loadDeferredRun(runId);
  }

  /**
   * 按需回放**指定的一轮**：渲染端滚到它的骨架行、或点轮次导航条时请求。
   *
   * 「不在延迟表里」就等于「这一轮的行早就发过」（或本来就是本面板跑出来的），再全量重放只会被
   * 渲染端的幂等闸门逐条丢掉——所以只有确实延迟过的那一轮才重读。
   */
  private loadDeferredRun(runId: string): void {
    if (!runId) return;
    let wasDeferred = false;
    const deferred = this.deferredRunIds;
    if (deferred) {
      const idx = deferred.indexOf(runId);
      wasDeferred = idx >= 0;
      if (idx >= 0) deferred.splice(idx, 1);
      if (deferred.length === 0) this.deferredRunIds = null;
      this.postHistoryDeferred();
    }
    if (this.runStreams.has(runId)) return;
    if (!wasDeferred) {
      const run = this.conversation.runs.find((r) => r.runId === runId);
      if (run && run.lastSeq > 0) return;
    }
    void this.daemon
      .ensureClient()
      .then((client) => {
        // 懒加载单轮同样按住：否则滚回旧轮次会逐条重放一整轮。
        // `sliding`：这一轮必然是**已结束的终态轮**（非终态轮全在 immediate 里），回放是纯
        // 历史且可能极长（实测一条 76k 事件的轮）——固定 4s hold 一到就 release，剩下的
        // 几万条事件全部逐条 runEvent 外发，webview CPU/内存爆涨直到崩溃。滑动续期让事件
        // 还在流就一直按住、按 1500 行一批分帧，流结束才释放。
        this.replayPostHold.hold([runId], true);
        this.startStream(client, runId, 0);
      })
      .catch((e: unknown) => {
        this.log.warn(`lazy history replay of ${runId} failed: ${describeError(e)}`);
      });
  }

  // ---------------------------------------------------------------------
  // 投影对账（对齐 Agent 主窗口；见 @laji/ui/projection-reconcile）
  // ---------------------------------------------------------------------

  private startProjectionCheckTimer(): void {
    if (this.projectionCheckTimer !== null) return;
    this.projectionCheckTimer = setInterval(() => {
      if (this.disposed) return;
      this.postProjectionCheck();
    }, PROJECTION_CHECK_INTERVAL_MS);
    this.projectionCheckTimer.unref?.();
  }

  private stopProjectionCheckTimer(): void {
    if (this.projectionCheckTimer === null) return;
    clearInterval(this.projectionCheckTimer);
    this.projectionCheckTimer = null;
  }

  /**
   * 下发权威水位（对账参考量）。每一跳只对账**相邻上游**：渲染端对账面板宿主（这里），
   * 宿主对账 daemon。发的是**宿主投影的 `lastSeq`**，不是另查 daemon 拿的 max seq ——
   * 它表示「宿主已持有、且可能已经转发给你的进度」，正是渲染端该比对的量。
   */
  private postProjectionCheck(): void {
    const runs = normalizeConversationState(this.conversation).runs;
    if (runs.length === 0) return;
    this.post({
      type: "projectionCheck",
      seqs: runs.map((r) => ({ runId: r.runId, maxSeq: r.lastSeq })),
    });
  }

  /**
   * 渲染端请求差额重放：本地投影落后，或检测到序号空洞。
   *
   * 复用 `startStream` 自带的「先按 seq 回放、再切 live」语义，所以这里只要从请求水位重建
   * 一条流即可，不需要另写一套补帧协议。`startStream` 会先取消该 run 现有的流；两边重叠的
   * 帧由渲染端的 `(runId, seq)` 幂等吸收（`applyRunEvent` 的 `ev.seq <= lastSeq` 早退）。
   *
   * 边界：只接受本会话里的 run（渲染端可能带着上一个会话的记忆来请求），且只在确实落后时
   * 才动 —— 否则就是对着已同步的投影做无谓的 daemon 往返。
   */
  private async replayRunRequest(runId: string, fromSeq: number): Promise<void> {
    if (this.disposed) return;
    const run = normalizeConversationState(this.conversation).runs.find((r) => r.runId === runId);
    if (!run) return;
    const from = Number.isFinite(fromSeq) && fromSeq > 0 ? Math.floor(fromSeq) : 0;
    if (from >= run.lastSeq) return;
    try {
      const client = await this.daemon.ensureClient();
      this.log.info(`run ${runId}: webview watermark ${from} < ${run.lastSeq}; replaying diff`);
      this.startStream(client, runId, from);
    } catch (e) {
      this.log.warn(`run ${runId}: replay request failed: ${describeError(e)}`);
    }
  }

  /** Session chain (root turn first) for any run in it, via ListRuns with a GetRun fallback. */
  private async resolveSessionChain(client: DaemonClient, anchorRunId: string): Promise<RunSummaryProto[]> {
    // 按会话分页：否则长会话的前几轮会被挤出窗口，链首缺失。
    const all = await client.listRuns(this.settings.historyLimit, false, true);
    const entries = all.map(toRunListEntry);
    const bySummaryId = new Map(all.map((r) => [r.run_id, r]));
    const byId = new Map(entries.map((r) => [r.runId, r]));
    const anchor = byId.get(anchorRunId);
    // Sub-agent runs are excluded from ListRuns by default; GetRun still resolves them.
    if (!anchor) {
      const fetched = await client.getRun(anchorRunId);
      return fetched ? [fetched] : [];
    }

    const sessionRoot = resolveSessionRoot(anchor.runId, anchor.parentRunId, byId);
    const chain = collectSessionChain(sessionRoot, entries)
      .map((e) => bySummaryId.get(e.runId))
      .filter((r): r is RunSummaryProto => r !== undefined);
    if (chain.some((r) => r.run_id === sessionRoot)) return chain;

    // ListRuns can page the root turn out from under a long session; fetch it directly so the
    // timeline is never returned without the turn the sidebar row points at.
    const rootSummary = bySummaryId.get(sessionRoot) ?? (await client.getRun(sessionRoot));
    if (rootSummary) return [rootSummary, ...chain.filter((r) => r.run_id !== sessionRoot)];
    return chain;
  }

  /** Open a child sub-agent run in a modal overlay without replacing the parent session. */
  async openSubagentRun(runId: string): Promise<void> {
    const resolvedRunId = resolveSubagentChildRunId(this.conversation, runId) ?? runId.trim();
    if (!resolvedRunId) {
      this.notice("error", "sub-task run id is missing");
      return;
    }
    if (this.subagentOverlay?.runId === resolvedRunId) {
      this.postSubagentDetail(true);
      return;
    }
    const token = ++this.subagentOpenToken;
    const priorOverlay = this.subagentOverlay?.conversation ?? null;
    this.cancelSubagentOverlayLocal();

    const seeded = seedSubagentOverlayConversation(this.conversation, resolvedRunId);
    if (seeded) {
      this.subagentOverlay = { runId: resolvedRunId, conversation: seeded, stream: null };
      this.postSubagentDetail(true);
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
      subagent: true,
      mode: modeFromProto(summary.approval_mode),
      modelId: modelLabelFromProto(summary.model),
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: Number(summary.created_at_ms) || Date.now(),
      replay: isTerminalStatus(status),
    };
    const conversation = prepareSubagentOverlayAfterSummary(
      this.conversation,
      priorOverlay ?? seeded,
      meta,
      status,
      resolvedRunId,
    );
    const overlayRun = conversation.runs[0];
    const hasCachedTimeline = (overlayRun?.items.length ?? 0) > 0;
    const afterSeq = overlayRun?.lastSeq ?? 0;

    this.subagentOverlay = { runId: canonicalRunId, conversation, stream: null };
    this.postSubagentDetail(true);

    if (isTerminalStatus(status) && hasCachedTimeline) {
      return;
    }

    if (token !== this.subagentOpenToken) return;
    this.subscribeOverlayStream(client, canonicalRunId, hasCachedTimeline ? afterSeq : 0, 0);
  }

  private onSubagentOverlayEvent(runId: string, raw: RunEventProto): void {
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    const ev = normalizeRunEvent(raw);
    if (!ev) return;
    if (ev.kind === "delta" || ev.kind === "reasoning") {
      this.subagentOverlayResumeAttempts = 0;
      // Buffer streaming text; the flush timer merges consecutive same-kind deltas into one
      // reduce pass (see `flushSubagentOverlayDeltas`).
      //
      // 已应用水位及以下、以及同一个 pending 组里 seq 不递增的帧都是**重投**（续订重放、镜像与
      // 弹层两条流的交叠）：既不能并入正文（否则弹层正文逐块加倍），也不能让合并帧只带批首的
      // seq —— 那样续订游标会退回，把已经落进正文的增量再放一遍。
      const applied = this.subagentOverlay.conversation.runs[0]?.lastSeq ?? 0;
      const last = this.subagentOverlayPending[this.subagentOverlayPending.length - 1];
      const replayed =
        ev.seq !== 0 &&
        (ev.seq <= applied || (last !== undefined && last.kind === ev.kind && ev.seq <= last.endSeq));
      if (!replayed) {
        if (last && last.kind === ev.kind) {
          last.texts.push(ev.text);
          if (ev.seq > last.endSeq) last.endSeq = ev.seq;
        } else {
          this.subagentOverlayPending.push({
            kind: ev.kind,
            seq: ev.seq,
            endSeq: ev.seq,
            timestampMs: ev.timestampMs,
            texts: [ev.text],
          });
        }
      }
      if (this.subagentOverlayDeltaTimer === null) {
        this.subagentOverlayDeltaTimer = setTimeout(() => {
          this.subagentOverlayDeltaTimer = null;
          this.flushSubagentOverlayDeltas();
        }, SUBAGENT_OVERLAY_DELTA_FLUSH_MS);
      }
      return;
    }
    this.flushSubagentOverlayDeltas();
    this.subagentOverlay.conversation = reduceConversation(this.subagentOverlay.conversation, {
      type: "runEvent",
      runId,
      event: ev,
    });
    this.queueSubagentDetailEvent(ev);
    if (ev.kind === "subagentStarted") {
      this.watchSubagent(runId, ev);
    } else if (ev.kind === "subagentFinished") {
      this.subagentStreams.get(ev.childRunId)?.cancel();
      this.subagentStreams.delete(ev.childRunId);
    }
  }

  /** Reduces buffered overlay deltas (merged per same-kind run) and queues one incremental frame. */
  private flushSubagentOverlayDeltas(): void {
    if (this.subagentOverlayDeltaTimer !== null) {
      clearTimeout(this.subagentOverlayDeltaTimer);
      this.subagentOverlayDeltaTimer = null;
    }
    const pending = this.subagentOverlayPending;
    this.subagentOverlayPending = [];
    if (!this.subagentOverlay || pending.length === 0) return;
    const runId = this.subagentOverlay.runId;
    for (const chunk of pending) {
      const text = chunk.texts.join("");
      if (text === "") continue;
      const event: RunEvent =
        chunk.kind === "delta"
          ? { kind: "delta", seq: chunk.endSeq, timestampMs: chunk.timestampMs, text }
          : { kind: "reasoning", seq: chunk.endSeq, timestampMs: chunk.timestampMs, text };
      this.subagentOverlay.conversation = reduceConversation(this.subagentOverlay.conversation, {
        type: "runEvent",
        runId,
        event,
      });
      this.queueSubagentDetailEvent(event);
    }
  }

  /**
   * (Re)subscribe the overlay event stream. A mid-run transport drop used to end the stream for
   * good — nothing else advances the child timeline (the mirror stream was cancelled on open) — so
   * the modal froze on the last rendered row while the run actually completed. Transient errors now
   * resync from the last applied `lastSeq` with backoff; `already completed` still ends normally.
   */
  private subscribeOverlayStream(client: DaemonClient, runId: string, afterSeq: number, attempt: number): void {
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    const stream = client.streamRun(runId, afterSeq, {
      onEvent: (raw) => this.onSubagentOverlayEvent(runId, raw),
      onEnd: () => void this.onSubagentOverlayStreamEnded(runId, null),
      onError: (err) => {
        const msg = describeError(err);
        if (/already completed/i.test(msg)) {
          void this.onSubagentOverlayStreamEnded(runId, null);
          return;
        }
        if (
          attempt < SUBAGENT_OVERLAY_STREAM_MAX_RETRIES &&
          this.subagentOverlay?.runId === runId
        ) {
          const nextSeq = this.subagentOverlay.conversation.runs[0]?.lastSeq ?? afterSeq;
          this.subagentOverlay.stream = null;
          this.log.warn(
            `sub-agent overlay ${runId}: stream error (${msg}); resync #${attempt + 1} from seq ${nextSeq}`,
          );
          setTimeout(() => {
            if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
            void this.daemon
              .ensureClient()
              .then((c) => this.subscribeOverlayStream(c, runId, nextSeq, attempt + 1))
              .catch(() => {});
          }, SUBAGENT_OVERLAY_STREAM_RETRY_MS * (attempt + 1));
          return;
        }
        void this.onSubagentOverlayStreamEnded(runId, msg);
      },
    });
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) {
      stream.cancel();
      return;
    }
    this.subagentOverlay.stream = stream;
    this.startSubagentOverlayLivenessTimer();
  }

  /**
   * 弹层活性看门狗。弹层打开期间每秒比一次两个水位：宿主镜像里的同一条子 run（卡片的数据源）
   * 与弹层自己这条流。镜像在长、弹层不动，说明 overlay 通道静默失联 —— 这时按用户手动恢复的
   * 同一步自愈（本地取消 + 重新打开），而不是干等它自己回来。
   */
  private startSubagentOverlayLivenessTimer(): void {
    if (this.subagentOverlayLivenessTimer !== null) return;
    this.subagentOverlayLivenessTimer = setInterval(
      () => void this.checkSubagentOverlayLiveness(),
      OVERLAY_LIVENESS_TICK_MS,
    );
  }

  private async checkSubagentOverlayLiveness(): Promise<void> {
    const overlay = this.subagentOverlay;
    if (this.disposed || !overlay) {
      this.stopSubagentOverlayLiveness();
      return;
    }
    if (this.subagentOverlayLivenessInFlight) return;

    const runId = overlay.runId;
    const now = Date.now();
    const seq = overlay.conversation.runs[0]?.lastSeq ?? 0;
    if (seq !== this.subagentOverlayLivenessSeq) {
      this.subagentOverlayLivenessSeq = seq;
      this.subagentOverlayLivenessIdleSince = now;
      this.subagentOverlayLivenessResyncs = 0;
      return;
    }
    if (this.subagentOverlayLivenessIdleSince === 0) {
      this.subagentOverlayLivenessIdleSince = now;
      return;
    }
    const idleSince = this.subagentOverlayLivenessIdleSince;
    if (now - idleSince < OVERLAY_LIVENESS_IDLE_MS) return;
    if (this.subagentOverlayLivenessResyncs >= MAX_OVERLAY_LIVENESS_RESYNCS) return;

    this.subagentOverlayLivenessInFlight = true;
    try {
      // 上游旁证一：宿主镜像里的同一个子 run。两个维度都要比：流式文本是**并进同一个 item**
      // 的，items 数不变时只有 seq 会动。
      const mirrored = seedSubagentOverlayConversation(this.conversation, runId)?.runs[0];
      const mirroredSeq = mirrored?.lastSeq ?? 0;
      const mirroredItems = mirrored?.items.length ?? 0;
      const overlayRun = overlay.conversation.runs[0];
      const overlayItems = overlayRun?.items.length ?? 0;
      const overlaySeq = overlayRun?.lastSeq ?? 0;

      // 上游旁证二：daemon 的权威状态。终态帧漏投（或镜像也被暂停）时，弹层同样会永久停在
      // 「运行中」，靠它收口。
      let liveStatus: RunStatus | null = null;
      try {
        const client = await this.daemon.ensureClient();
        const summary = await client.getRun(runId);
        if (summary) liveStatus = runStatusFromProto(summary.status);
      } catch {
        /* 取不到状态就只按镜像旁证判断 */
      }
      if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
      this.subagentOverlayLivenessIdleSince = now;

      if (liveStatus !== null && isTerminalStatus(liveStatus)) {
        const currentRun = this.subagentOverlay.conversation.runs[0];
        if (currentRun && !isTerminalStatus(currentRun.status)) {
          this.subagentOverlay.conversation = syncOverlayRunStatus(
            this.subagentOverlay.conversation,
            runId,
            liveStatus,
            now,
          );
          this.postSubagentDetail(true);
          this.log.warn(
            `sub-agent overlay ${runId}: run is ${liveStatus} but the terminal frame never arrived; closed it out locally`,
          );
        }
        return;
      }
      if (mirroredSeq <= overlaySeq && mirroredItems <= overlayItems) {
        return; // 上游也没新内容：这条 run 只是安静，不打扰
      }

      const idleSeconds = Math.max(Math.round((now - idleSince) / 1000), OVERLAY_LIVENESS_IDLE_MS / 1000);
      this.log.warn(
        `sub-agent overlay ${runId}: silent for ~${idleSeconds}s while the mirrored child ran ahead (mirror seq ${mirroredSeq}/${mirroredItems} items, overlay seq ${overlaySeq}/${overlayItems} items); re-opening the overlay`,
      );
      this.subagentOverlayLivenessResyncs += 1;
      this.subagentOverlayLivenessIdleSince = 0;
      this.subagentOverlayLivenessSeq = 0;
      this.cancelSubagentOverlayLocal();
      await this.openSubagentRun(runId);
    } catch (e) {
      this.log.warn(`sub-agent overlay ${runId}: liveness check failed: ${describeError(e)}`);
    } finally {
      this.subagentOverlayLivenessInFlight = false;
    }
  }

  private stopSubagentOverlayLiveness(): void {
    if (this.subagentOverlayLivenessTimer !== null) {
      clearInterval(this.subagentOverlayLivenessTimer);
      this.subagentOverlayLivenessTimer = null;
    }
    this.subagentOverlayLivenessSeq = 0;
    this.subagentOverlayLivenessIdleSince = 0;
    this.subagentOverlayLivenessResyncs = 0;
  }

  private async onSubagentOverlayStreamEnded(runId: string, error: string | null): Promise<void> {
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
    this.subagentOverlay.stream = null;
    // Flush buffered deltas first so the tail of the stream isn't dropped by the terminal reduce.
    this.flushSubagentOverlayDeltas();
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;

    // 弹层打开时子 run 的镜像流已被取消（见 `openSubagentRun`），这条弹层流是它唯一的进度来源。
    // 静默断流（onEnd，无 error）以前只是把最后一帧 post 出去就结束，弹层会永远停在那帧 ——
    // 典型表现就是「卡在思考中、只打了一点」，只有关掉重开才会因重新订阅而恢复。
    // 只要 daemon 仍报告该 run 在运行，就从已应用水位续订（退避随重试次数增长，有数据即清零）。
    let liveStatus: RunStatus | null = null;
    try {
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(runId);
      if (summary) liveStatus = runStatusFromProto(summary.status);
    } catch {
      /* 取不到状态就按原来的收口处理 */
    }
    if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;

    if (liveStatus !== null) {
      this.subagentOverlay.conversation = syncOverlayRunStatus(
        this.subagentOverlay.conversation,
        runId,
        liveStatus,
        Date.now(),
      );
      if (!isTerminalStatus(liveStatus)) {
        this.subagentOverlayResumeAttempts += 1;
        const attempt = this.subagentOverlayResumeAttempts;
        const delay = SUBAGENT_OVERLAY_STREAM_RETRY_MS * Math.min(attempt, 5);
        this.log.warn(
          `sub-agent overlay ${runId}: stream ended while the run is live; resubscribe #${attempt} in ${delay}ms`,
        );
        this.postSubagentDetail();
        setTimeout(() => {
          if (!this.subagentOverlay || this.subagentOverlay.runId !== runId) return;
          const resumeFrom = this.subagentOverlay.conversation.runs[0]?.lastSeq ?? 0;
          void this.daemon
            .ensureClient()
            .then((c) => this.subscribeOverlayStream(c, runId, resumeFrom, 0))
            .catch(() => {});
        }, delay);
        if (error) this.log.error(`sub-agent overlay ${runId}: stream error: ${error}`);
        return;
      }
    }

    this.subagentOverlay.conversation = reduceConversation(this.subagentOverlay.conversation, {
      type: "streamEnded",
      runId,
      error,
    });
    // Terminal frame: force past the keyframe-throttle window, it can never be the dropped one.
    this.postSubagentDetail(true);
    if (error) this.log.error(`sub-agent overlay ${runId}: stream error: ${error}`);
  }

  /** Cancel overlay streams without notifying the webview (before swapping to another child run). */
  private cancelSubagentOverlayLocal(): void {
    this.subagentOverlay?.stream?.cancel();
    if (this.subagentDetailPostTimer !== null) {
      clearTimeout(this.subagentDetailPostTimer);
      this.subagentDetailPostTimer = null;
    }
    this.subagentDetailPostDirty = false;
    if (this.subagentDetailEventTimer !== null) {
      clearTimeout(this.subagentDetailEventTimer);
      this.subagentDetailEventTimer = null;
    }
    this.subagentDetailPendingEvents = [];
    if (this.subagentOverlayDeltaTimer !== null) {
      clearTimeout(this.subagentOverlayDeltaTimer);
      this.subagentOverlayDeltaTimer = null;
    }
    this.subagentOverlayPending = [];
    this.stopSubagentOverlayLiveness();
    this.subagentOverlay = null;
  }

  closeSubagentOverlay(): void {
    if (!this.subagentOverlay) return;
    this.cancelSubagentOverlayLocal();
    this.post({ type: "subagentDetail", open: false, runId: "", conversation: EMPTY_CONVERSATION, error: null });
  }

  /**
   * Queues one already-applied overlay event for the next incremental frame. Called per stream
   * event, so it is coalesced on `SUBAGENT_DETAIL_POST_MIN_INTERVAL_MS` (leading edge + one trailing
   * flush): without that a fast-streaming child run floods the webview and the modal freezes
   * mid-run.
   */
  private queueSubagentDetailEvent(ev: RunEvent): void {
    if (!this.subagentOverlay) return;
    this.subagentDetailPendingEvents.push(ev);
    if (this.subagentDetailEventTimer !== null) return;
    this.postSubagentDetailEvents();
    this.subagentDetailEventTimer = setTimeout(() => {
      this.subagentDetailEventTimer = null;
      this.postSubagentDetailEvents();
    }, SUBAGENT_DETAIL_POST_MIN_INTERVAL_MS);
  }

  private postSubagentDetailEvents(): void {
    const events = this.subagentDetailPendingEvents;
    this.subagentDetailPendingEvents = [];
    if (!this.subagentOverlay || events.length === 0) return;
    this.post({ type: "subagentDetailEvents", runId: this.subagentOverlay.runId, events });
    if (Date.now() - this.subagentDetailKeyframeAt >= SUBAGENT_DETAIL_KEYFRAME_MS) {
      this.postSubagentDetail();
    }
  }

  /**
   * Full-conversation overlay frame (keyframe), coalesced to one per post interval (leading edge +
   * one trailing flush). Progress no longer rides this frame (see `queueSubagentDetailEvent`), so it
   * is reserved for open, terminal and the periodic self-heal. `force` skips the trailing window for
   * terminal frames, which must not be the ones that get coalesced away.
   */
  private postSubagentDetail(force = false): void {
    if (!this.subagentOverlay) return;
    if (this.subagentDetailPostTimer !== null) {
      if (!force) {
        this.subagentDetailPostDirty = true;
        return;
      }
      clearTimeout(this.subagentDetailPostTimer);
      this.subagentDetailPostTimer = null;
    }
    this.doPostSubagentDetail();
    this.subagentDetailPostTimer = setTimeout(() => {
      this.subagentDetailPostTimer = null;
      if (this.subagentDetailPostDirty && this.subagentOverlay) {
        this.subagentDetailPostDirty = false;
        this.doPostSubagentDetail();
      }
    }, SUBAGENT_DETAIL_POST_MIN_INTERVAL_MS);
  }

  private doPostSubagentDetail(): void {
    if (!this.subagentOverlay) return;
    // The snapshot is built from the conversation these events were already reduced into, so the
    // webview would only skip them as replays; drop them instead of shipping them twice.
    this.subagentDetailPendingEvents = [];
    if (this.subagentDetailEventTimer !== null) {
      clearTimeout(this.subagentDetailEventTimer);
      this.subagentDetailEventTimer = null;
    }
    this.subagentDetailKeyframeAt = Date.now();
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

  // ---------------------------------------------------------------------
  // Checkpoints
  // ---------------------------------------------------------------------

  /** ListCheckpoints for the history panel; failures are reported inline in the panel row. */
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

  /**
   * Restore the files a run touched to a checkpoint (the pre-run snapshot or an
   * undo snapshot). The daemon only accepts terminal runs (FAILED_PRECONDITION
   * otherwise), appends a `CheckpointRestored` event to the run and returns an
   * undo checkpoint id so the rollback itself can be reverted. The response is
   * folded into the conversation as the same event, so the summary card updates
   * immediately instead of waiting for a replay.
   */
  private async restoreCheckpoint(runId: string, checkpointId: string): Promise<void> {
    const run = this.conversation.runs.find((r) => r.runId === runId);
    const count = run?.changes?.files.length ?? 0;
    const isUndo = run?.restored?.undoCheckpointId === checkpointId;
    const what = isUndo
      ? `undo the last restore of run ${runId.slice(0, 8)}`
      : `restore ${count > 0 ? `${count} file${count === 1 ? "" : "s"}` : "the workspace"} to the state before run ${runId.slice(0, 8)}`;
    const confirm = await vscode.window.showWarningMessage(
      `Nerve: ${what}? Unsaved editor changes to those files will be overwritten on disk.`,
      { modal: true },
      "Restore",
    );
    if (confirm !== "Restore") return;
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
      this.notice(
        failed.length > 0 ? "error" : "info",
        `checkpoint restored: ${parts.join(", ")}. Undo checkpoint id: ${res.undo_checkpoint_id}`,
      );
    } catch (e) {
      const text = describeError(e);
      this.log.error(`RestoreCheckpoint(${checkpointId}) failed: ${text}`);
      this.notice("error", `restore failed: ${text}`);
    }
  }

  // ---------------------------------------------------------------------
  // Editor integration
  // ---------------------------------------------------------------------

  private async pickFile(): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      this.post({ type: "filePicked", path: null });
      this.notice("error", "open a folder first to attach files");
      return;
    }
    try {
      const picked = await pickWorkspaceFile(root);
      this.post({ type: "filePicked", path: picked });
    } catch (e) {
      this.post({ type: "filePicked", path: null });
      this.notice("error", `file picker failed: ${describeError(e)}`);
    }
  }

  private async searchFiles(requestId: number, query: string, limit: number): Promise<void> {
    try {
      const paths = await searchWorkspaceFiles(query, limit);
      this.post({ type: "fileSearchResults", requestId, paths, error: null });
    } catch (e) {
      this.post({ type: "fileSearchResults", requestId, paths: [], error: describeError(e) });
    }
  }

  private async readAttachmentPreview(requestId: number, rel: string): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      this.post({ type: "attachmentPreviewResult", requestId, dataUrl: null, error: "no workspace folder" });
      return;
    }
    try {
      const dataUrl = await readWorkspaceAttachmentPreview(root, rel);
      this.post({ type: "attachmentPreviewResult", requestId, dataUrl, error: null });
    } catch (e) {
      this.post({ type: "attachmentPreviewResult", requestId, dataUrl: null, error: describeError(e) });
    }
  }

  private loadModelInteractions(requestId: number, sessionRootRunId: string, runId: string): void {
    try {
      const result = readModelInteractions(sessionRootRunId, runId);
      this.post({
        type: "modelInteractionsResult",
        requestId,
        available: result.available,
        path: result.path,
        records: result.records,
        error: null,
      });
    } catch (e) {
      this.post({
        type: "modelInteractionsResult",
        requestId,
        available: false,
        path: null,
        records: [],
        error: describeError(e),
      });
    }
  }

  private async savePaste(
    requestId: number,
    items: Array<{ name: string; mimeType: string; dataBase64: string }>,
  ): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      this.post({ type: "savePasteResult", requestId, paths: [], error: "no workspace folder" });
      return;
    }
    try {
      const paths = await saveWorkspacePaste(root, items);
      this.post({ type: "savePasteResult", requestId, paths, error: null });
    } catch (e) {
      this.post({ type: "savePasteResult", requestId, paths: [], error: describeError(e) });
    }
  }

  /** Select and expand the workspace file in the Explorer when opened from chat. */
  private async revealWorkspaceFileInExplorer(abs: string): Promise<void> {
    try {
      await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(abs));
    } catch (e) {
      this.log.info(`revealInExplorer failed for ${abs}: ${describeError(e)}`);
    }
  }

  private async openDiff(toolName: string, argumentsJson: string, preview: string): Promise<void> {
    const root = workspaceRoot();
    const target = toolTargetPath(toolName, argumentsJson);
    const title = `${toolShortName(toolName)}: ${target ?? "preview"}`;

    if (root && target) {
      const abs = path.resolve(root, target);
      let current: string | null = null;
      try {
        current = await fs.readFile(abs, "utf8");
      } catch {
        current = null;
      }
      const proposed = computeProposedContent(toolName, argumentsJson, current);
      const trimmedPreview = preview.trim();
      const hasToolPreview =
        trimmedPreview !== "" && parseUnifiedDiff(trimmedPreview).some((line) => line.kind === "hunk");
      if (proposed !== null && current !== proposed) {
        const { left, right } = this.diffs.register(target, current ?? "", proposed);
        await vscode.commands.executeCommand("vscode.diff", left, right, `${title} (proposed)`);
        await this.revealWorkspaceFileInExplorer(abs);
        return;
      }
      if (hasToolPreview && target) {
        const sides = splitUnifiedDiff(preview);
        if (sides) {
          const { left, right } = this.diffs.register(target, sides.before, sides.after);
          await vscode.commands.executeCommand("vscode.diff", left, right, title);
          await this.revealWorkspaceFileInExplorer(abs);
          return;
        }
        const uri = this.diffs.registerSingle("preview.diff", preview);
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.languages.setTextDocumentLanguage(doc, "diff");
        await vscode.window.showTextDocument(doc, { preview: true });
        await this.revealWorkspaceFileInExplorer(abs);
        return;
      }
      if (proposed !== null) {
        const { left, right } = this.diffs.register(target, current ?? "", proposed);
        await vscode.commands.executeCommand("vscode.diff", left, right, `${title} (proposed)`);
        await this.revealWorkspaceFileInExplorer(abs);
        return;
      }
    }
    const sides = splitUnifiedDiff(preview);
    if (sides) {
      const { left, right } = this.diffs.register(target ?? "preview.txt", sides.before, sides.after);
      await vscode.commands.executeCommand("vscode.diff", left, right, `${title} (hunks only)`);
      if (root && target) {
        await this.revealWorkspaceFileInExplorer(path.resolve(root, target));
      }
      return;
    }
    if (preview.trim() === "") {
      this.notice("info", "this tool call has no preview");
      return;
    }
    const uri = this.diffs.registerSingle("preview.diff", preview);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(doc, "diff");
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /**
   * Open a file clicked in a tool card, a `FilesChanged` card or the file chips.
   *
   * A path that belongs to a run's `FilesChanged` summary opens as a diff against
   * that run's checkpoint (`GetCheckpointFile` = the content before the run
   * started); everything else opens as a document.
   */
  /** Resolve a workspace-relative path to an absolute path inside the workspace, or null. */
  private resolveWorkspacePath(rel: string): string | null {
    const root = workspaceRoot();
    if (!root) return null;
    const abs = path.resolve(root, rel);
    const relative = path.relative(root, abs);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return abs;
  }

  /** File right-click → 在浏览器中打开: hand the resolved file to the OS default browser. */
  private async openInBrowser(rel: string): Promise<void> {
    const abs = this.resolveWorkspacePath(rel);
    if (!abs) {
      this.notice("error", `cannot open ${rel}: outside the workspace`);
      return;
    }
    try {
      await vscode.env.openExternal(vscode.Uri.file(abs));
    } catch (e) {
      this.notice("error", `cannot open ${rel} in browser: ${describeError(e)}`);
    }
  }

  /** File right-click → 复制路径: absolute path when inside the workspace, else the raw path. */
  private async copyFilePath(rel: string): Promise<void> {
    await vscode.env.clipboard.writeText(this.resolveWorkspacePath(rel) ?? rel);
  }

  /** PlanCard「打开完整计划」: show the plan markdown in an untitled editor (no file is written). */
  private async openPlan(title: string, markdown: string): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: markdown });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (e) {
      this.notice("error", `cannot open plan ${title}: ${describeError(e)}`);
    }
  }

  private async openFile(rel: string, line?: number, endLine?: number): Promise<void> {
    const root = workspaceRoot();
    if (!root) return;
    const abs = path.resolve(root, rel);
    const relative = path.relative(root, abs);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      this.notice("error", `refusing to open a path outside the workspace: ${rel}`);
      return;
    }
    const changed = line === undefined ? this.changedFileCheckpoint(rel) : null;
    // 图片进不了文本编辑器：`openTextDocument` 会抛 "file is binary or uses an
    // unsupported text encoding"（用户看到的就是那句报错）。`vscode.open` 把
    // 非文本文档交给 VS Code 自己的图片预览，缩放/适配窗口与编辑器内一致。
    if (isImagePath(rel)) {
      try {
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(abs));
        await this.revealWorkspaceFileInExplorer(abs);
      } catch (e) {
        this.notice("error", `cannot open ${rel}: ${describeError(e)}`);
      }
      return;
    }
    if (changed && (await this.openChangedFileDiff(abs, rel, changed.checkpointId, changed.runId))) {
      await this.revealWorkspaceFileInExplorer(abs);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (line !== undefined && line >= 1) {
        const start = line - 1;
        const end = Math.max(start, (endLine ?? line) - 1);
        const range = new vscode.Range(start, 0, end, 0);
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
      await this.revealWorkspaceFileInExplorer(abs);
    } catch (e) {
      this.notice("error", `cannot open ${rel}: ${describeError(e)}`);
    }
  }

  /** Newest run that reported `rel` in its `FilesChanged` summary; null when no run touched the file. */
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

  /** True once a diff editor was opened; false when there is no usable base and the caller should open the document. */
  private async openChangedFileDiff(abs: string, rel: string, checkpointId: string, runId: string): Promise<boolean> {
    let client: DaemonClient;
    try {
      client = await this.daemon.ensureClient();
    } catch (e) {
      this.log.info(`diff base for ${rel} unavailable (daemon unreachable: ${describeError(e)}); opening the document`);
      return false;
    }
    const result = await checkpointFileBase(client, checkpointId, rel);
    if (!result.ok) {
      this.log.info(`no checkpoint base for ${rel} in run ${runId} (${result.reason === "error" ? result.detail : result.reason}); opening the document`);
      return false;
    }
    let current: string;
    try {
      current = await fs.readFile(abs, "utf8");
    } catch (e) {
      this.log.info(`cannot read ${rel} for the diff (${describeError(e)}); opening the document`);
      return false;
    }
    const title = `${rel} — before run ${runId.slice(0, 8)}${result.base.truncated ? " (base truncated)" : ""}`;
    if (result.base.text === current) {
      this.log.info(`${rel} matches its checkpoint content in run ${runId}; opening the document`);
      return false;
    }
    // Left side is a virtual document holding the snapshot; the right side is the
    // file on disk, so edits and language services stay available in the diff.
    const left = this.diffs.registerSingle(rel, result.base.text);
    await vscode.commands.executeCommand("vscode.diff", left, vscode.Uri.file(abs), title);
    return true;
  }

  /**
   * Cursor-style multi-file review: one changes editor for every path in the run
   * summary (`vscode.changes`), or a single side-by-side diff when only one file
   * differs from its checkpoint base.
   */
  private async openRunReview(runId: string, checkpointId: string, paths: string[]): Promise<void> {
    const root = workspaceRoot();
    if (!root || paths.length === 0) return;

    let client: DaemonClient;
    try {
      client = await this.daemon.ensureClient();
    } catch (e) {
      this.notice("error", `cannot open review: ${describeError(e)}`);
      await this.openFile(paths[0]!);
      return;
    }

    const resources: [vscode.Uri, vscode.Uri, vscode.Uri][] = [];
    for (const rel of paths) {
      const abs = path.resolve(root, rel);
      const relative = path.relative(root, abs);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue;

      const label = vscode.Uri.file(abs);
      const base = await checkpointFileBase(client, checkpointId, rel);
      let current: string | null = null;
      try {
        current = await fs.readFile(abs, "utf8");
      } catch {
        current = null;
      }

      if (!base.ok) {
        if (current !== null) {
          const left = this.diffs.registerSingle(`${rel}#before`, "");
          resources.push([label, left, label]);
        }
        continue;
      }

      if (current === null) {
        const left = this.diffs.registerSingle(`${rel}#before`, base.base.text);
        const right = this.diffs.registerSingle(`${rel}#after`, "");
        resources.push([label, left, right]);
        continue;
      }

      if (base.base.text === current) continue;

      const left = this.diffs.registerSingle(`${rel}#before`, base.base.text);
      resources.push([label, left, label]);
    }

    if (resources.length === 0) {
      await this.openFile(paths[0]!);
      return;
    }

    if (resources.length === 1) {
      const [label, left, right] = resources[0]!;
      const title = `${path.basename(label.fsPath)} — before run ${runId.slice(0, 8)}`;
      await vscode.commands.executeCommand("vscode.diff", left, right, title);
      return;
    }

    const title = `Review — ${resources.length} files (run ${runId.slice(0, 8)})`;
    await vscode.commands.executeCommand("vscode.changes", title, resources);
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  /** Drop the visible chat without cancelling daemon runs or their event streams. */
  private detachConversation(): void {
    this.conversation = EMPTY_CONVERSATION;
    this.sessionRunIds.clear();
    this.clearDeferredRuns();
  }

  /**
   * Whether an event for `runId` belongs to the session on screen. A replayed session streams
   * every turn in its chain, so membership is the chain set — not just the runs the reducer has
   * rows for yet. Gating on the reducer alone dropped later turns' events (and their terminal
   * `FilesChanged` summary that fills `run.changes`) when their skeleton had not been created.
   */
  private runInConversation(runId: string): boolean {
    return this.sessionRunIds.has(runId) || this.conversation.runs.some((r) => r.runId === runId);
  }

  private dispatch(action: Parameters<typeof reduceConversation>[1]): void {
    this.conversation = reduceConversation(this.conversation, action);
  }

  private publishUsage(): void {
    const next = conversationUsage(this.conversation);
    if (
      next.inputTokens === this.lastUsage.inputTokens &&
      next.outputTokens === this.lastUsage.outputTokens &&
      next.runs === this.lastUsage.runs &&
      next.costUsdMicros === this.lastUsage.costUsdMicros
    ) {
      return;
    }
    this.lastUsage = next;
    this.onUsageChange.fire(next);
  }

  private post(msg: HostToWebview): void {
    this.poster?.(msg);
  }

  private notice(level: "info" | "error", message: string): void {
    if (level === "info") {
      this.log.info(message);
      return;
    }
    void vscode.window.showErrorMessage(`Nerve: ${message}`);
  }

  dispose(): void {
    this.disposed = true;
    this.replayPostHold.dispose();
    this.stopProjectionCheckTimer();
    if (this.subagentMirrorPollTimer) {
      clearInterval(this.subagentMirrorPollTimer);
      this.subagentMirrorPollTimer = null;
    }
    this.stopSubagentOverlayLiveness();
    for (const timer of this.subagentStreamRetryTimers.values()) clearTimeout(timer);
    this.subagentStreamRetryTimers.clear();
    for (const s of this.subagentScanStreams.values()) s.cancel();
    this.subagentScanStreams.clear();
    this.closeSubagentOverlay();
    this.cancelAllRunStreams();
    for (const s of this.subagentStreams.values()) s.cancel();
    this.subagentStreams.clear();
    this.onActiveChange.dispose();
    this.onUsageChange.dispose();
  }
}

/** Timeline row metadata from a daemon `RunSummary`; `replay` marks pre-existing turns. */
function runMetaFromSummary(summary: RunSummaryProto, replay: boolean): RunMeta {
  return {
    runId: summary.run_id,
    prompt: summary.user_prompt,
    parentRunId: summary.parent_run_id || null,
    subagent: isSubagentKind(summary.kind),
    mode: modeFromProto(summary.approval_mode),
    modelId: modelLabelFromProto(summary.model),
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: Number(summary.created_at_ms) || Date.now(),
    replay,
    ...(summary.schedule_job_id?.trim() ? { scheduleJobId: summary.schedule_job_id.trim() } : {}),
  };
}

/** Newest finished turn in the chain — the parent a follow-up must attach to. */
function newestFinishedRunId(chain: readonly RunSummaryProto[]): string | null {
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const summary = chain[i];
    if (!summary) continue;
    if (isTerminalStatus(runStatusFromProto(summary.status))) return summary.run_id;
  }
  return null;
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

function shortRunId(runId: string): string {
  const id = runId.trim();
  return id.length > 8 ? id.slice(0, 8) : id;
}

function brief(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function toCheckpointEntry(c: CheckpointSummaryProto): CheckpointEntry {
  return {
    checkpointId: c.checkpoint_id,
    label: c.label ?? "",
    createdAtMs: Number(c.created_at_ms) || 0,
    fileCount: Number(c.file_count) || 0,
  };
}

function sameRoot(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "");
  return norm(a) === norm(b);
}

