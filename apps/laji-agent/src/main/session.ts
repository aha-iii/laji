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

import { checkpointFileBase, type CheckpointBaseResult } from "@laji/client-core/daemon/checkpoint";
import { app, clipboard, dialog, shell } from "electron";
import { stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { DaemonClient, RunStream } from "@laji/client-core/daemon/client";
import {
  describeError,
  explainError,
  friendlyStreamErrorMessage,
  isDaemonTransportFailure,
  isOversizedStreamMessageError,
  isStreamResumeRetryable,
} from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { mainT } from "./i18n";
import { buildSessionShareSnapshot, renderShareHtml, sessionShareFilename } from "@laji/client-core/shared/export";
import { summarizeArgs, toolShortName, toolTargetPath } from "@laji/client-core/shared/args";

import type { ApprovalToastPrompt, ApprovalToastRequest } from "../shared/approval-toast";
import { isHtmlFilePath } from "../shared/prototype-preview-path";
import { computeProposedContent, parseUnifiedDiff, splitUnifiedDiff } from "@laji/client-core/shared/diff";
import { isTerminalStatus, normalizeRunEvent, runStatusFromProto } from "@laji/client-core/shared/events";
import { findChangedFileCheckpoint, posixRel, runChangesOf } from "./changed-file-checkpoint";
import { captureSubtaskCardProbe, probeEnabled } from "./subtask-card-probe";
import {
  capturedEventText,
  dumpSubagentEvent,
  dumpSubagentStreamOpen,
  subagentDumpEnabled,
} from "./subagent-event-dump";
import { isDaemonRestartedRun, isRecoverableFailedRun, isUserStoppedRun, SILENT_CONTINUE_PROMPT } from "@laji/client-core/shared/run-continue";
import {
  createRunFieldsFromComposer,
  memoryPolicyProtoFromUi,
  runPolicyFromUiMode,
  sandboxScopeFromRunPolicy,
  type UiMemoryPolicy,
  type UiSandboxScope,
  uiModeFromRunPolicy,
  type UiRunPolicyId,
} from "@laji/client-core/shared/run-policy";
import type { RunEvent, RunStatus } from "@laji/client-core/shared/events";
import { toolCancelModeToProto } from "@laji/client-core/shared/messages";
import type { DesktopSettings } from "../shared/settings";
import { autoHiddenProfileNames } from "../shared/auto-models";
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
  RunItem,
  RunMeta,
  RunView,
  UiMode,
  UiToolSurface,
} from "@laji/client-core/shared/model";
import { DAEMON_DEFAULT_MODEL_ID, EMPTY_CONVERSATION, EMPTY_EDITOR_CONTEXT, PROFILE_MODEL_ID_PREFIX } from "@laji/client-core/shared/model";
import { AUTO_MODEL_ID, findModelOption, isDaemonModelLabel, mergeModelOptions, enrichModelOption, modelSpecForCreateRun, resolvableModelOptions, resolveModelSelection, unresolvableProfileName } from "@laji/client-core/shared/models";
import type { ModelSelectionMatch, ModelSettings, SendModelVerdict } from "@laji/client-core/shared/models";
import { buildContextHintsPathsForWire, mergeRunDisplayAttachmentPaths, parsePrompt, toSelectionHint, explicitPathsForWire, skillWirePaths } from "@laji/client-core/shared/prompt";
import type { ApprovalModeProto, CheckpointSummaryProto, CreateRunRequestProto, DaemonModelCatalog, RunEventProto, RunSummaryProto, SelectionProto } from "@laji/client-core/shared/protocol";
import {
  activeRun,
  collectSubagentWatchHints,
  conversationUsage,
  mirroredChildSeedStatus,
  normalizeConversationState,
  parallelBatchStillLive,
  parallelMultitaskParentId,
  activeComposerSessionRuns,
  pendingApprovals,
  pendingModeSwitches,
  pendingPlans,
  pendingQuestions,
  reduceConversation,
  resolveSubagentChildRunId,
  prepareSubagentOverlayAfterSummary,
  seedSubagentOverlayConversation,
  subagentTaskFromParent,
  syncOverlayRunStatus,
} from "@laji/client-core/shared/reducer";
import { subtaskModalPrompt } from "@laji/client-core/shared/subagent-display";
import { isSubagentKind, modeFromProto, modelIdFromProto, modelLabelFromProto, TOOL_SURFACE_COMPANION_PROTO, toolSurfaceToProto } from "@laji/client-core/shared/summary";import { defaultToolSurfaceForPath, isCompanionSpacePath, isWorkbenchPath } from "../shared/state";
import { PROVIDER_PRESETS } from "../shared/providers";
import { PET_SPACE_DIR_NAME } from "../shared/user-data-layout";

import type { DesktopEvent, InvokeResult } from "../shared/desktop-messages";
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
import { markPlanFileStatus, planBuildPrompt, readPlanMarkdown, writePlanMarkdown } from "./plan-build";
import { findReadableFilePath, resolveReadablePath } from "./files";
import { ORPHAN_EVENTS_PER_RUN, detectSeqGap, runLastSeq } from "./session-projection";
import { bindSessionWorktree, createSessionWorktree } from "./session-worktree";
import { RunEventPostBuffer, type RunEventFlushMode } from "./run-event-post-buffer";
import type { TimelineCacheStore } from "./timeline/timeline-cache";
import { TimelineController } from "./timeline/timeline-controller";
import { runMetaFromSummary } from "./timeline/session-loader";

export interface SessionDaemon {
  readonly connection: ConnectionState;
  ensureClient(): Promise<DaemonClient>;
  reconnect(): Promise<boolean>;
  recoverConnection(): Promise<boolean>;
  handleTransportFailure(reason: string): Promise<boolean>;
  restart(): Promise<void>;
}

export interface SessionMemory {
  session(workspace: string): WorkspaceSession | null;
  setSession(workspace: string, patch: Partial<WorkspaceSession>): void;
}

export interface SessionHost {
  post(msg: HostToWebview): void;
  /**
   * 定向投递：`undefined` = Agent 主窗口，否则是该 editor webContents id。
   *
   * 会话帧以前只有广播一条路，于是「每读者一份」的东西（延迟清单、排他状态）没法只发一份。
   * 广播仍走 `post`；只有读者私有的消息才用这个。
   */
  postTo(editorId: number | undefined, msg: HostToWebview): void;
  pushDesktop(ev: DesktopEvent): void;
  applySuggestedTitle?(workspace: string, sessionRootRunId: string, title: string): void;
  /**
   * 桌面层切工作区：store 的 `currentWorkspace` 与渲染层一起换。
   * 缺省时只能退到会话内部切，侧栏空间树与标题栏会停在原目录。
   */
  switchWorkspace?(path: string, name?: string): boolean;
  /** Full persisted preferences (SSOT: StateStore on disk + in-memory). */
  desktopSettings(): DesktopSettings;
  /** Native notification; implementations decide whether the window focus makes it redundant. */
  notify(title: string, body: string): void;
  /** 右下角审批通知窗（Windows 上原生通知加不了按钮，只能自绘）。缺省时回落到 `notify`。 */
  notifyApproval?(request: ApprovalToastRequest): void;
  /** 应用外提示卡（提问 / 计划 / 模式切换）：卡上只提示，决策回主窗。 */
  notifyAttention?(prompt: ApprovalToastPrompt): void;
  confirm(message: string, okLabel: string): Promise<boolean>;
  /**
   * 子代理审批的模态确认框。与 {@link confirm} 分开：它多一档「允许本次运行全部」，
   * 让用户一次点击终结联网类子 run 的逐调用审批轰炸。
   */
  confirmApproval(message: string, okLabel: string): Promise<"allow" | "allowAll" | "deny">;
  /** Current file content for diff bases; null when unreadable. */
  readWorkspaceFile(root: string, rel: string): Promise<string | null>;
  /** Fuzzy workspace file search for the inline `@` mention picker. */
  searchWorkspaceFiles(query: string, limit: number): Promise<string[]>;
  /** Closest real workspace path for a loosely written reference (`run-activity.ts`); null when unclear. */
  matchWorkspaceFile?(rel: string, anchors?: readonly string[]): Promise<string | null>;
  /** `RunMetrics` arrived for a run: feed the local usage ledger (main/usage-store.ts). */
  recordUsage(entry: UsageEntry): void;
  /** Hide automation runs from workspace sidebar until fire log persists runId. */
  pinHiddenAutomationRun?(runId: string): void;
  attachScheduledJobRun?(jobId: string, runId: string, fireId?: string): void;
  failLatestScheduledFire?(jobId: string, note: string): void;
  failScheduledFire?(jobId: string, fireId: string, note: string): void;
}

export interface SessionSettings {
  model: ModelSettings;
  defaultMode: UiMode;
  /**
   * 在**活跃 Run** 内热切换审批模式 / 沙箱（daemon `SetRunPolicy`）。
   * 关闭时切换只在下一次 `send` 的 CreateRun 生效（历史行为）。
   */
  livePolicySwitch?: boolean;
  /** Restore active streams after reconnect unless disabled in settings. */
  resumeRunsAfterReconnect?: boolean;
  /** Extra per-run diagnostic log lines (tokens, cost, duration); nothing leaves the machine. */
  telemetry: boolean;
  /** BCP 47 UI locale; forwarded to daemon for reply-language selection. */
  locale: string;
  maxToolCalls: number;
  maxOutputTokens: number;
  maxWallSeconds: number;
  /** Returns CreateRun.expert field (active id, empty, or `none`). */
  resolveCreateRunExpert?: () => string;
  /**
   * Re-write config.toml model profiles from the current settings and hot-reload the daemon.
   * Invoked before CreateRun when the composer picked a `profile:` the live daemon does not know
   * (config-sync drift), so a stale daemon self-heals instead of failing the run.
   */
  repairModelProfiles?: () => Promise<void>;
}

/**
 * Cap for a checkpoint diff base, matching the panel's own file read limit
 * (`files.ts` FILE_READ_MAX_BYTES): both sides of the diff are held in the
 * renderer, so a larger base would only be partially comparable anyway.
 */
const DIFF_BASE_MAX_BYTES = 2 * 1024 * 1024;

/** True when `abs` is an existing regular file; any stat error counts as "no". */
async function pathIsFile(abs: string): Promise<boolean> {
  try {
    return (await stat(abs)).isFile();
  } catch {
    return false;
  }
}

/** Cap on anchor tokens gathered per click; `probeUnderAnchors` stats each of them. */
const ANCHOR_TOKEN_LIMIT = 400;
/** Newest runs whose tool arguments are scanned; older turns have long been superseded. */
const ANCHOR_RUN_LIMIT = 20;

/**
 * Path-looking tokens inside a tool call's arguments: a shell command names the output
 * directory it writes into, a write tool names the file it wrote. Anchors only disambiguate
 * (`probeUnderAnchors` stats them), so over-collecting is harmless and under-collecting is not.
 */
function argsPathTokens(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.replace(/\\\//g, "/").split(/[^\w./@+-]+/)) {
    const cleaned = token.replace(/[.:]+$/, "");
    if (cleaned.length > 2 && cleaned.includes("/")) out.push(cleaned);
  }
  return out;
}
/** Mirror stream open retry spacing after gRPC channel loss (ms). */
const SUBAGENT_STREAM_BACKOFF_MS = 5_000;
/**
 * Periodic mirror reconcile period (ms). Aligned with the K8s informer's unconditional
 * relist: even when nothing looks broken, re-derive the projection from the source of
 * truth so a silent divergence (live connection, quiet state) cannot persist.
 */
const MIRROR_RECONCILE_INTERVAL_MS = 15_000;
/**
 * How many times a run's stream is re-established (seq gap or dropped connection) before the
 * controller stops retrying. Bounds reconnect loops when the daemon keeps replaying the same hole.
 */
const MAX_STREAM_RESUME_ATTEMPTS = 3;

/** runEvent coalescing: flush cadence and buffer cap (see `post`). */
const RUN_EVENT_BATCH_FLUSH_MS = 40;
const RUN_EVENT_BATCH_MAX = 128;

/**
 * Hard ceiling on how long one replay batch may suppress finished turns' rows.
 *
 * The batch normally releases as soon as the last stored turn's subscription settles and the owner
 * posts the reduced timeline. That is a promise about streaming, though, and a subscription that
 * never settles would leave the history suppressed for good — a running session reopened to nothing
 * but its live "thinking" line. Past this deadline the batch delivers what it has.
 */
const REPLAY_BATCH_MAX_HOLD_MS = 4_000;

/**
 * How long an opening session's *still-running* turns stay on the replay cadence.
 *
 * A live turn's stored rows are history exactly like a finished turn's, but `initialFlushMode`
 * only recognises a terminal run as replay. On the live beat those rows arrive one frame every
 * 40 ms, so a session opened on a running turn visibly grew batch by batch. Starting them on the
 * replay cadence and handing the run to the live beat after this grace keeps the opening a single
 * paint without delaying the answer that follows it.
 */
const OPEN_HISTORY_GRACE_MS = 400;

/**
 * Finished-turn history cadence.
 *
 * A pre-existing turn's rows are read out of SQLite in one fast burst and nothing about them will
 * ever change, so they are accumulated on an idle timer (every arrival postpones it) and land as a
 * single frame instead of animating in. `startStream` additionally flushes the run when its
 * subscription settles, so a turn that streams faster than the idle window still arrives whole. The
 * cap only splits a very long turn into a few frames rather than one oversized message.
 */
const RUN_EVENT_REPLAY_FLUSH_MS = 150;
const RUN_EVENT_REPLAY_MAX_EVENTS = 8192;

/**
 * Turns opened immediately when a session is opened. A live turn must subscribe at once — bus events
 * published without a subscriber are dropped — so these are always the newest turns of the chain;
 * everything older replays behind them.
 */
const HISTORY_IMMEDIATE_TAIL = 6;
/**
 * With lazy history on, only the newest turn is opened. The user asked to land on the last turn and
 * fetch the rest on demand (scroll to the top, or click a turn in the rail): that is what turns
 * "opening a 25-turn, 180k-event session" from tens of seconds of replay into one turn's work.
 */
const LAZY_IMMEDIATE_TAIL = 1;
/**
 * 读一帧的**渲染端**身份：Agent 主窗口，或某个编辑器窗口的 webContents id。
 *
 * 帧是广播的，但「哪些轮次我还没读过」是每个渲染端各自的账。分区键里必须带它，否则两个窗口
 * 抢同一个会话时共用一条延迟队列，先到的那次 `splice` 把轮次拿走，另一个窗口的补历史请求打在
 * 空队列上、直接 return —— 屏幕上那一轮永远是「会话加载中…」。
 */
export type ReaderId = "primary" | `editor:${number}`;
/** 主窗口的读者身份。渲染端没报身份时按它算（老路径兼容）。 */
export const PRIMARY_READER: ReaderId = "primary";

function deferKey(reader: ReaderId, sessionRootRunId: string): string {
  return `${reader}\u0000${sessionRootRunId}`;
}

/** `editor:12` → `12`（定向投递要用的 webContents id）。 */
function editorReaderId(reader: ReaderId): number | undefined {
  if (reader === PRIMARY_READER) return undefined;
  const id = Number(reader.slice("editor:".length));
  return Number.isFinite(id) ? id : undefined;
}
/**
 * 手动放行排队项后的对账延迟：正常路径靠 Executing 事件把行物化掉，事件丢了（断流/丢帧）
 * 就得用 GetRun 兜底，否则那一行会永远显示「排队中」。
 */
const QUEUE_RECONCILE_AFTER_START_MS = 1_500;

/**
 * 待发队列元素。两种语义共用一条队列（渲染器只看到 `id`/`prompt`）：
 * - `intent`：只活在主进程里的「发送意图」，排队期零 run；放行时才 CreateRun。
 * - `held`（`daemon-held` 回滚档）：daemon 侧已建的 `start_held` run，`id` 即 run id。
 */
type QueuedParallelItem = {
  id: string;
  text: string;
  mode: UiMode;
  modelId: string;
  options: SendOptions;
  sessionRootRunId: string | null;
  workspaceRoot: string;
  sandboxScope?: UiSandboxScope;
  enqueuedAtMs: number;
} & ({ kind: "intent" } | { kind: "held"; meta: RunMeta });

/**
 * Sub-agent overlay post cadence. The overlay used to post its full conversation, and a streaming
 * child run emits hundreds of deltas per second — one IPC message + one modal re-render per delta
 * froze the detail view while the run was still alive. Same lesson as `post`'s runEvent batching.
 * Streaming progress now rides `subagentDetailEvents` (deltas only) on this cadence, and the full
 * snapshot below is demoted to a keyframe.
 *
 * 150ms → 400ms（2026-10-15 实测）：弹层帧仍会让宿主整棵 chat 树（含主时间线）重渲，单帧成本与
 * 已渲染行数相关（父会话 900 行 + 弹层 1500 行时单帧 ~74ms）。150ms 节奏下 10s 内长任务占住主线程
 * 4.9s、fps 31；拉到 400ms 后降到 2.1s、fps 49。弹层是次级视图，0.4s 的流式粒度仍远快于人的感知。
 */
const SUBAGENT_DETAIL_POST_MIN_INTERVAL_MS = 400;
/**
 * Keyframe interval for the overlay's full snapshot while it streams. Incremental frames carry only
 * what changed, so this bounds how long a dropped batch can leave the modal stale: the next
 * keyframe heals it instead of the user having to close and reopen the modal. Deliberately much
 * slower than the post cadence — the frame is O(items), its job is converging, not progress.
 */
const SUBAGENT_DETAIL_KEYFRAME_MS = 1_000;

/**
 * 子代理审批弹框去重 + 重放消抖窗口。重放（镜像流从 0 重放 / 会话恢复）会把历史上的
 * approval_requested 逐条重新投递；紧随其后的 tool_finished 会在几十毫秒内把 reducer 里的
 * 待审批标记为已决。若在事件到达瞬间同步弹原生框，一次会话重放就会把整段历史的 N 个审批
 * 全部弹成叠层模态框（2026-10-04 实测：一个 88 家公司调研子 run 带 58 条审批事件，重启后
 * 重放把系统弹到卡死，且点任何按钮 daemon 都回 no pending approval）。所以弹框前先让子弹
 * 飞一会儿：延迟后再查 reducer，仍 pending 才是真请求。
 */
const SUBAGENT_APPROVAL_DIALOG_DELAY_MS = 750;

/** Overlay streaming-delta coalescing cadence; matches `RUN_EVENT_BATCH_FLUSH_MS`. */
const SUBAGENT_OVERLAY_DELTA_FLUSH_MS = 40;
/** Overlay stream resync: transient SSE drops retry instead of freezing the modal mid-run. */
const SUBAGENT_OVERLAY_STREAM_MAX_RETRIES = 3;
const SUBAGENT_OVERLAY_STREAM_RETRY_MS = 1_000;
/**
 * 弹层活性看门狗：轮询间隔、静默判据、连续自愈上限。
 *
 * `onSubagentOverlayStreamEnded` 只覆盖「流被关掉」那一种断法。还有一种更安静的：流**没关**、
 * 就是不吐帧（半开连接 / daemon 侧长期无声），弹层于是永久停在最后一帧 —— 而弹层打开时子 run
 * 的镜像流已被取消（见 `openSubagentRun`），没有第二条通路会把它推起来。实测形态：卡片
 * （宿主镜像）一直在动、只有弹层冻住，关掉重开立刻恢复。所以判据不用猜：**宿主镜像已前进、
 * 弹层水位不动**就是弹层这条通道漏了。
 */
const OVERLAY_LIVENESS_TICK_MS = 1_000;
const OVERLAY_LIVENESS_IDLE_MS = 5_000;
/** 连续自愈无效时停止打扰（宿主镜像每次前进都会重置计数）。 */
const MAX_OVERLAY_LIVENESS_RESYNCS = 3;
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
  private runPolicy: UiRunPolicyId;
  private sandboxScope: UiSandboxScope;
  /** Composer 记忆档位；`inherit` = 跟随设置页 / config.toml 默认。 */
  private memoryPolicy: UiMemoryPolicy = "inherit";
  /**
   * Composer 勾选的技能 / 连接器 / 专家（渲染层推来的最新快照，按 session root 归属）。
   * 下一次 CreateRun 由渲染层自己带；这里存一份是为了**运行中**也能推 SetRunPolicy，
   * 且不能把 A 会话的选择串到 B 会话的 Run 上，故记上归属键。
   */
  private composerPicks: {
    sessionRootRunId: string;
    skills: string[];
    connectors: string[];
    experts: string[];
  } | null = null;
  /** Composer mode before an in-run switch to Plan; restored when the plan is rejected. */
  private runPolicyBeforePlan: UiRunPolicyId | null = null;
  private toolSurface: UiToolSurface;
  private modelId: string;
  /** Live StreamRun handles keyed by run id (multitask may stream several runs). */
  private readonly runStreams = new Map<string, RunStream>();
  /** Bumped on each StreamRun (re)start; stale subscriptions must not mutate timeline state. */
  private readonly runStreamGen = new Map<string, number>();
  /**
   * 懒加载历史：会话加载时被推迟、等渲染端滚到它再回放的 run（读者 → 会话根 → 链序 run id，
   * 最旧在前）。帧字节约束挤掉行的轮次也登记在这里（见 `markRunsDeferredByBudget`）：两者在渲染端
   * 是同一件事 ——「还没读过、要不要去取」。
   *
   * 键是 `deferKey(readerId, sessionRootRunId)`：帧是**广播**的，但「哪些轮次我还没读过」是每个
   * 渲染端各自的账。早先按会话单存一份，两个窗口看同一会话时共用一条队列 —— 谁先 `splice` 谁拿走，
   * 另一个窗口的补历史请求打在一条已经空掉的队列上直接 return，屏幕上那一轮永久停在
   * 「会话加载中…」。分区之后各记各的账，互不侵蚀。
   */
  private readonly deferredHeadRuns = new Map<string, string[]>();
  /**
   * 每个读者的延迟链**原样**（最旧在前）：后来加入的读者（编辑器窗口中途打开同一条会话）从这里
   * 复制一份自己的初始账本 —— 主窗口已经补过的轮次不算它读过。
   */
  private readonly deferredFullChain = new Map<string, string[]>();
  /**
   * 每个渲染端当前在看哪个会话（读者身份 → 会话根）。渲染端带来的 `loadOlderTurns`/`loadRun`
   * 靠它落到自己那一份队列上；缺席时退回 `activeSessionRootForDefer`（主窗口的老路径）。
   */
  private readonly readerSessions = new Map<ReaderId, string>();
  /** 最近一次激活的会话根 —— 老路径（渲染端不自报身份）的默认读者会话。 */
  private activeSessionRootForDefer: string | null = null;
  /** 点「分叉」后待生效的来源 Run：下一条消息以它为历史前缀，但作为新会话根。 */
  private pendingForkFromRunId: string | null = null;
  /** Per-run reconnect/resume attempts after a stream error (cleared on clean end). */
  private readonly streamResumeAttempts = new Map<string, number>();
  /**
   * Runs currently projected as「正在重连」(`RunView.streamState`). Kept so the state is cleared
   * exactly once — on the first event the resumed stream delivers, or when the window closes.
   */
  private readonly streamStateRuns = new Set<string>();
  /** Prevents seq-gap / orphan replay from opening parallel StreamRun reconnects for one run. */
  private readonly reconnectInFlight = new Set<string>();
  /** Runs where the user chose "allow all": later approvals are auto-approved. */
  private readonly autoAllow = new Set<string>();
  /**
   * Sub-agent streams opened only to surface their approvals (a child run in Ask
   * mode blocks in AWAITING_APPROVAL like any run). Keyed by child run id.
   */
  private readonly subagentStreams = new Map<string, RunStream>();
  /** In-flight mirror stream opens; prevents duplicate ensureClient per parent event. */
  private readonly subagentStreamPending = new Set<string>();
  /** Per-child backoff after a transport failure (channel shut down / UNAVAILABLE). */
  private readonly subagentStreamBackoffUntil = new Map<string, number>();
  /** Global backoff while the daemon channel is down (shared by all mirror opens). */
  private subagentStreamGlobalBackoffUntil = 0;
  /** Dedupe one warn line per child (or "channel") during a backoff window. */
  private readonly subagentStreamWarned = new Set<string>();
  /** 已弹过框/已处理过的子代理审批（`childRunId:callId`）；防止重复投递叠出多个模态框。 */
  private readonly subagentApprovalDialogs = new Set<string>();
  /**
   * callId → 拥有该审批的 run。审批卡可能被渲染在会话根的时间线里（子代理镜像/会话线程化），
   * 点击传来的 runId 就会是根 run，而 daemon 的 pending 挂在真实归属 run 上 —— 直接转发必报
   * "no pending approval"，界面上就是「按钮点了没反应」。投递前用这张表纠正归属。
   */
  private readonly approvalOwners = new Map<string, string>();
  /** Periodic mirror reconcile (K8s-style unconditional resync against silent divergence). */
  private mirrorReconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** Last `desynced` value pushed per child, so health re-posts are edge-triggered only. */
  private readonly mirrorHealthPosted = new Map<string, boolean>();
  /** Modal overlay for a delegated child run; parent timeline stays visible underneath. */
  private subagentOverlay: { runId: string; conversation: ConversationState; stream: RunStream | null } | null = null;
  /** Overlay post throttle: leading-edge timer + trailing dirty flag (see `postSubagentDetail`). */
  private subagentDetailPostTimer: ReturnType<typeof setTimeout> | null = null;
  private subagentDetailPostDirty = false;
  /** Applied overlay events queued for the next `subagentDetailEvents` frame. */
  private subagentDetailPendingEvents: RunEvent[] = [];
  private subagentDetailEventTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last full-snapshot keyframe post (see `SUBAGENT_DETAIL_KEYFRAME_MS`). */
  private subagentDetailKeyframeAt = 0;
  /** 弹层流「静默断流→续订」的次数；下一次事件真正到达时清零（见 `onSubagentOverlayStreamEnded`）。 */
  private subagentOverlayResumeAttempts = 0;
  /** 弹层活性看门狗（见 `OVERLAY_LIVENESS_TICK_MS`）。 */
  private subagentOverlayLivenessTimer: ReturnType<typeof setInterval> | null = null;
  private subagentOverlayLivenessInFlight = false;
  /** 上一轮观察到的弹层水位；变化即代表弹层还活着。 */
  private subagentOverlayLivenessSeq = 0;
  private subagentOverlayLivenessIdleSince = 0;
  private subagentOverlayLivenessResyncs = 0;
  /**
   * Overlay streaming-delta coalescing: buffered text deltas reduced in one pass on a short
   * timer. appendDelta copies the growing answer string per event, so a fast stream would burn
   * main-process CPU rebuilding it hundreds of times per second.
   */
  private subagentOverlayPending: { kind: "delta" | "reasoning"; seq: number; endSeq: number; timestampMs: number; texts: string[] }[] = [];
  private subagentOverlayDeltaTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumps on each openSubagentRun; stale async work must not post overlay state. */
  private subagentOpenToken = 0;
  /**
   * 并行/多任务待发队列，由主进程持有。两种条目共用一条队列（见 `QueuedParallelItem`）：
   * `intent` 排队期零 run、放行才 CreateRun；`held` 是 daemon 侧已建的 `start_held` run
   * （回滚档），`onRunEvent` 在其首个非 created 状态事件上物化时间线行。
   * 放行时机：面板「立即开始」或本会话「运行中的任务全部结束」。
   */
  private parallelQueue: QueuedParallelItem[] = [];
  /** `intent-<n>` 序号：意图 id 不与 daemon run id 混淆（旧路径只认 run id）。 */
  private parallelQueueIntentSeq = 0;
  /** postParallelQueue 兜底放行的去重闸：快照可能高频触发，放行尝试每拍最多一次。 */
  private parallelQueueDrainScheduled = false;
  /**
   * Events received before their run existed on any timeline. `reduceConversation`
   * ignores events for unknown runs, so they are held here and replayed by
   * `flushOrphanRunEvents` once the run is registered; discarding them instead
   * is what loses sub-agent and continuation output.
   */
  private readonly orphanRunEvents = new Map<string, RunEvent[]>();
  /**
   * Ordered outbound gate for `runEvent` / `runEventBatch`, with one cadence for a live turn and
   * another for the stored history of a finished one (see `run-event-post-buffer.ts`).
   *
   * Built lazily: it closes over `host`, and a parameter property is assigned after field
   * initializers run, so constructing it eagerly in a field would capture `undefined`.
   */
  private runEventPostBuffer: RunEventPostBuffer | null = null;

  /** Outbound cadence per subscribed run; resolved in `startStream`, dropped when it ends. */
  private readonly runEventModes = new Map<string, RunEventFlushMode>();
  /** Live-beat handoff deadlines for turns opened as history (see `OPEN_HISTORY_GRACE_MS`). */
  private readonly runEventGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private get runEventPost(): RunEventPostBuffer {
    let buffer = this.runEventPostBuffer;
    if (buffer === null) {
      buffer = new RunEventPostBuffer({
        post: (msg) => this.host.post(msg),
        liveFlushMs: RUN_EVENT_BATCH_FLUSH_MS,
        liveMaxEvents: RUN_EVENT_BATCH_MAX,
        replayFlushMs: RUN_EVENT_REPLAY_FLUSH_MS,
        replayMaxEvents: RUN_EVENT_REPLAY_MAX_EVENTS,
      });
      this.runEventPostBuffer = buffer;
    }
    return buffer;
  }
  /** Runs currently being materialized by `adoptOrphanRun` (one in-flight GetRun each). */
  private readonly adoptingRuns = new Set<string>();
  /** Set by restoreAfterRendererLoad; cleared after `ready` reattaches in-flight sessions. */
  private rendererReloadPending = false;
  /** 编辑器面板是窗口级的，但「当前文件 / 选区」属于打开它时所在的那个会话：
   * 别的会话既不该看到这枚 chip，更不该在发送时把它带上。 */
  private editorBySession = new Map<string, EditorContext>();

  /** 读写落到「当前聚焦会话」这一格；草稿 / 无会话用空 key。 */
  private get editor(): EditorContext {
    return this.editorBySession.get(this.activeSessionRootRunId ?? "") ?? EMPTY_EDITOR_CONTEXT;
  }

  private set editor(next: EditorContext) {
    this.editorBySession.set(this.activeSessionRootRunId ?? "", next);
  }

  /** 草稿（空 key）里的编辑器上下文承接给刚建出来的会话。 */
  private adoptDraftEditorContext(sessionRootRunId: string): void {
    const draft = this.editorBySession.get("");
    if (draft === undefined) return;
    if (!this.editorBySession.has(sessionRootRunId)) this.editorBySession.set(sessionRootRunId, draft);
    this.editorBySession.delete("");
  }
  private disposed = false;
  private sessionSyncInFlight: Promise<void> | null = null;
  private modelCatalog: DaemonModelCatalog | null = null;
  private readonly activeListeners = new Set<(active: boolean) => void>();
  /** Deferred file diff open — pushed after run completes so the chat pane is not displaced mid-run. */
  /**
   * Runs whose stream this controller restarted from a held buffer, so an `onEnd` racing the
   * restart does not look like a clean finish. Cleared once the new stream reports end.
   */
  private readonly runStreamsRestarted = new Set<string>();
  /** Dedupe one-line logs for proto events this build cannot map to a card. */
  private readonly unmappedEventLogged = new Set<string>();

  constructor(
    private readonly daemon: SessionDaemon,
    private readonly memory: SessionMemory,
    private readonly host: SessionHost,
    private readonly log: Logger,
    private settings: SessionSettings,
    timelineCache: TimelineCacheStore | null = null,
  ) {
    this.mode = settings.defaultMode;
    this.runPolicy = runPolicyFromUiMode(settings.defaultMode);
    this.sandboxScope = sandboxScopeFromRunPolicy(this.runPolicy);
    this.toolSurface = "auto";
    this.modelId = this.resolveModelId(null);
    this.timeline = new TimelineController({
      // Route frames through `this.post` (not the raw host) so they cannot overtake
      // buffered runEvents: frames are state transitions that assume the events
      // before them have been applied by the renderer.
      host: { post: (msg) => this.postTimelineFrame(msg) },
      log,
      ensureClient: () => this.daemon.ensureClient(),
      defaults: () => ({ mode: this.mode, modelId: this.modelId }),
      cache: timelineCache,
      lazyHistory: () => this.lazyHistoryEnabled(),
      onFrameRunsDropped: (sessionRootRunId, runIds) =>
        this.markRunsDeferredByBudget(sessionRootRunId, runIds),
      onSessionFocused: (sessionRootRunId) => this.postHistoryDeferred(sessionRootRunId),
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

  /** Session root to mirror when the user explicitly opens laji-vscode from Agent. */
  focusedSessionRootRunId(): string | null {
    return this.activeSessionRootRunId ?? this.rememberedSelectedRoot();
  }

  onActiveChange(listener: (active: boolean) => void): () => void {
    this.activeListeners.add(listener);
    return () => {
      this.activeListeners.delete(listener);
    };
  }

  get isRunActive(): boolean {
    return activeRun(this.conversation) !== null;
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

  /**
   * 外部表面（桌宠）展示的「当前在做什么」：会话标题优先，工作区名兜底。
   * 只取标题不取正文：联动是旁路，不该把对话内容带出窗口。
   */
  currentTaskLabel(): string {
    const id = this.activeSessionRootRunId;
    const custom = id && this.workspaceRoot ? this.memory.session(this.workspaceRoot)?.taskTitles?.[id] : null;
    if (custom) return custom;
    const title = this.sessionView.title?.trim() ?? "";
    return title || this.workspaceName;
  }

  /** Active model id after workspace switch (scheduled cron uses this, not renderer state). */
  scheduledAutomationModelId(): string {
    return this.modelId;
  }

  updateSettings(settings: SessionSettings): void {
    const prev = this.settings.model;
    this.settings = settings;
    const modelChanged =
      prev.provider !== settings.model.provider ||
      prev.modelId !== settings.model.modelId ||
      prev.baseUrl !== settings.model.baseUrl;
    this.modelId = modelChanged ? this.pickerModel().defaultId : this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
  }

  /**
   * 设置里的模型账号变了：daemon 已按新的 `[[model.profiles]]` 重载，但本进程的 catalog
   * 还是上次拉取的快照。重拉一次再推 `config`，否则 Composer 仍按旧快照列出已删除厂商的模型。
   */
  async resyncModelCatalog(): Promise<void> {
    await this.refreshModelCatalog();
    this.modelId = this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
  }

  /**
   * Switch the window to another workspace. Background runs keep streaming; the
   * visible chat switches to a fresh draft for the new workspace.
   */
  setWorkspace(root: string | null, name: string): boolean {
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
    this.runPolicy = runPolicyFromUiMode(this.mode);
    this.sandboxScope =
      remembered?.sandboxScope ?? sandboxScopeFromRunPolicy(this.runPolicy);
    this.memoryPolicy = remembered?.memoryPolicy ?? "inherit";
    this.toolSurface = remembered?.toolSurface ?? defaultToolSurfaceForPath(root);
    this.modelId = this.resolveModelId(remembered?.modelId ?? null);
    this.restoreEfforts(remembered ?? null);
    this.editorBySession.clear();
    if (root !== null && isWorkbenchPath(root)) {
      const draftHome = (remembered?.selectedSessionRootRunId?.trim() ?? "") === "";
      if (draftHome) this.applyWorkbenchDraftComposerDefaults();
    }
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
    // A remembered session is restored by daemon replay, so `init` must already name it
    // (`beginRestore`), exactly like the renderer-reload path below. Posting a draft frame here
    // instead is what made the timeline vanish: the renderer adopts a blank draft, and if the
    // replay is slow, superseded or fails there is nothing left on screen to restore it from.
    this.timeline.beginRestore(selectedId, root);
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
    this.runPolicy = runPolicyFromUiMode(this.mode);
    this.sandboxScope =
      remembered?.sandboxScope ?? sandboxScopeFromRunPolicy(this.runPolicy);
    this.memoryPolicy = remembered?.memoryPolicy ?? "inherit";
    this.toolSurface = remembered?.toolSurface ?? defaultToolSurfaceForPath(root);
    this.modelId = this.resolveModelId(remembered?.modelId ?? null);
    this.restoreEfforts(remembered);
    this.parentRunId = remembered?.parentRunId ?? null;
    this.editorBySession.clear();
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
    this.editorBySession.delete(sessionRootRunId);
    for (const runId of ids) {
      this.runStreams.get(runId)?.cancel();
      this.runStreams.delete(runId);
      this.orphanRunEvents.delete(runId);
      this.autoAllow.delete(runId);
      this.adoptingRuns.delete(runId);
    }
    this.dropDeferredChainAll(sessionRootRunId);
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
    const { options, defaultId } = this.pickerModel();
    return {
      workspaceName: this.workspaceName,
      workspaceRoot: this.workspaceRoot,
      models: options,
      defaultMode: this.settings.defaultMode,
      defaultToolSurface: "auto",
      defaultModelId: defaultId,
      globalEffort: this.globalEffort,
      modelEfforts: Object.fromEntries(this.modelEfforts),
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
    // The renderer is being handed a whole conversation here (untrimmed), so whatever the dedupe
    // guard remembers about the previous renderer no longer describes what is on screen.
    this.timeline.invalidateFrameDedupe();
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
      runPolicy: this.runPolicy,
      sandboxScope: this.sandboxScope,
      memoryPolicy: this.memoryPolicy,
      toolSurface: this.toolSurface,
      modelId: this.modelId,
      editor: this.editor,
      sessionView: this.timeline.viewForInit(frame, conversation),
      // 重启渲染进程（或刷新页面）后审批坞不能只看见当前会话：别的会话可能正在等审批。
      crossAttention: this.timeline.crossAttention(),
    };
    if (opts?.resetSession) {
      return { ...msg, resetSession: true };
    }
    return msg;
  }

  /**
   * `reader` = 发这条消息的渲染端（`undefined` → Agent 主窗口）。
   *
   * 帧是广播的，但「我现在在看哪条会话」「我要补哪些轮次」是每个窗口各自的账：编辑器窗口
   * `bootstrap:"sync"` 不做 activate 握手，只有靠这里带来身份，它的 `loadOlderTurns` 才不会落到
   * 主窗口那一份延迟队列上（那正是多轮会话在编辑器里永远转圈的成因）。
   */
  async handle(msg: WebviewToHost, reader: ReaderId = PRIMARY_READER): Promise<void> {
    switch (msg.type) {
      case "ready": {
        await this.refreshModelCatalog();
        this.modelId = this.resolveModelId(this.modelId);
        if (this.settings.model.modelId.trim() !== "") {
          const { defaultId, options } = this.pickerModel();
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
          const entry = this.timeline.get(selectedId);
          const skipRestore =
            entry !== null &&
            entry.loadState === "ready" &&
            !entry.fromCache &&
            this.workspaceRoot !== null &&
            sameWorkspace(this.workspaceRoot, selectedWs);
          this.post(this.initMessage());
          if (!skipRestore) {
            await this.restoreSelectedSession(selectedId, selectedWs);
          }
        }
        if (this.daemon.connection.status === "connected" && this.settings.resumeRunsAfterReconnect) {
          await this.syncActiveSessionAfterReconnect();
        }
        // Renderer reload (dev force reload) remounts with DEFAULT_SETTINGS until IPC returns;
        // push the authoritative store snapshot on every ready.
        this.host.pushDesktop({ type: "settings", settings: this.host.desktopSettings() });
        this.postParallelQueue();
        this.reconcileParallelQueue();
        // 投影收敛的两条兑底：ready 时把镜像流对齐一次（渲染器可能刚崩过重挂），
        // 并开始周期对账，防连接活着却静默发散。空闲会话不做无谓的 daemon 往返。
        if (normalizeConversationState(this.conversation).runs.some((r) => !isTerminalStatus(r.status))) {
          void this.resyncMirrorsNow();
        }
        this.startMirrorReconcileTimer();
        // 立刻下发一次权威水位：渲染器此刻的投影就是刚发出的 init 快照，两者若不一致
        // （IPC 丢帧、快照被裁、上次崩溃留下半截），它会马上请求差额重放，
        // 而不是等第一个对账周期（15s）才被发现。
        this.postProjectionCheck();
        return;
      }
      case "selectSession":
        await this.selectSession(msg.sessionRootRunId);
        // 切会话必须重推队列快照：排队行是按会话过滤的，不重推就会看到上一个会话的排队行。
        this.postParallelQueue();
        this.reconcileParallelQueue();
        return;
      case "loadOlderTurns":
        this.loadOlderTurns(reader);
        return;
      case "loadRun":
        this.loadRun(msg.runId, reader);
        return;
      case "readerSession":
        // 编辑器窗口自报在读哪条会话：让它拥有一份**不属于主窗口**的延迟链。
        this.setReaderSession(reader, msg.sessionRootRunId?.trim() || null);
        return;
      case "send":
        await this.send(
          msg.text,
          msg.mode,
          msg.modelId,
          msg.options,
          msg.sessionRootRunId ?? null,
          msg.forceNewSession === true,
          msg.sandboxScope,
          msg.modelOnce === true,
        );
        return;
      case "beginTask":
        this.newSession();
        if (msg.memoryPolicy !== undefined) this.setMemoryPolicy(msg.memoryPolicy);
        await this.send(msg.text, msg.mode, msg.modelId, msg.options, null, true, msg.sandboxScope);
        return;
      case "inlineEdit":
        await this.inlineEdit(msg.instruction);
        return;
      case "cancelRun":
        await this.cancel(msg.runId);
        return;
      case "parallelQueueStart":
        this.startQueuedParallel(msg.id);
        return;
      case "parallelQueueRemove":
        this.removeQueuedParallel(msg.id);
        return;
      case "parallelQueueUpdate":
        this.updateQueuedParallel(msg.id, msg.prompt);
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
      case "forkRun":
        this.log.info(`forkRun runId=${msg.runId} worktree=${msg.worktree === true}`);
        void this.forkRun(msg.runId, { worktree: msg.worktree === true });
        return;
      case "continueFrom":
        this.continueFrom(msg.runId);
        return;
      case "resumeBudget":
        await this.resumeBudget(msg.runId, msg.followUpText, msg.mediaPaths);
        return;
      case "resumeRun":
        await this.resumeRun(msg.runId, msg.followUpText, msg.mediaPaths);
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
        await this.openFile(msg.path, msg.line, msg.endLine, msg.openMode);
        return;
      case "openRunReview":
        await this.openRunReview(msg.runId, msg.checkpointId, msg.paths, msg.surface);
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
      case "resyncSubagents":
        // 渲染器承认自己的投影不可信（崩溃重挂 / 检测到空洞）。这里不看
        // `resumeRunsAfterReconnect`：那是「自动恢复」的开关，而这是用户显式要求的重同步。
        await this.resyncMirrorsNow();
        return;
      case "requestReplay":
        // 水位对账发现渲染器落后：只补差额（`fromSeq` 之后），不回放整份 transcript。
        await this.replayRunRequest(msg.runId, msg.fromSeq);
        return;
      case "setMode":
        this.setMode(msg.mode);
        return;
      case "setRunPolicy":
        this.setRunPolicy(msg.runPolicy);
        return;
      case "setSandboxScope":
        this.setSandboxScope(msg.sandboxScope);
        return;
      case "setMemoryPolicy":
        this.setMemoryPolicy(msg.memoryPolicy);
        return;
      case "setToolSurface":
        this.setToolSurface(msg.toolSurface);
        return;
      case "setModel":
        this.setModel(msg.modelId);
        return;
      case "setModelEffort":
        this.setModelEffort(msg.modelId, msg.budget);
        return;
      case "setModelContext":
        this.setModelContext(msg.modelId, msg.tokens);
        return;
      case "setGlobalEffort":
        this.setGlobalEffort(msg.budget);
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

  /**
   * 切换审批 mode。**不改写沙箱 scope**：plan/readonly 的只读语义由两处独立保证 ——
   * UI 侧 `ComposerSandboxToggles` 按 mode 派生显示，运行侧 `CreateRun` 走
   * `createRunFieldsFromComposer(mode, this.sandboxScope)` 强制 SANDBOX_POLICY_READ_ONLY。
   * 这里若把 `sandboxScope` 覆盖成 `read_only`，退出 plan（含 plan 批准后自动切回 auto）
   * 就再也无法还原用户原本的选择 —— 界面上表现为权限永久停在 View only。
   */
  setMode(mode: UiMode): void {
    const changed = mode !== this.mode;
    this.mode = mode;
    this.runPolicy = runPolicyFromUiMode(mode);
    this.remember({ mode });
    if (changed) this.pushLivePolicy();
  }

  setRunPolicy(runPolicy: UiRunPolicyId): void {
    this.runPolicy = runPolicy;
    this.mode = uiModeFromRunPolicy(runPolicy);
    this.sandboxScope = sandboxScopeFromRunPolicy(runPolicy);
    this.remember({ mode: this.mode, sandboxScope: this.sandboxScope });
    this.post({ type: "runPolicyChanged", runPolicy });
    this.post({ type: "sandboxScopeChanged", sandboxScope: this.sandboxScope });
  }

  setSandboxScope(sandboxScope: UiSandboxScope): void {
    const changed = sandboxScope !== this.sandboxScope;
    this.sandboxScope = sandboxScope;
    this.remember({ sandboxScope });
    this.post({ type: "sandboxScopeChanged", sandboxScope });
    if (changed) this.pushLivePolicy();
  }

  /**
   * 把当前 `mode × sandboxScope × memoryPolicy × 工具选择` 推给活跃 Run（设置 `livePolicySwitch`）。
   *
   * 各档位一起推：它们是各自独立的输入（`setMode` 有意不改写 `sandboxScope`），只推变动项
   * 会让 daemon 侧看到不同时刻拼出的中间态。
   * Run 不在跑 / 开关关闭 → 不发 RPC，策略仍由下一次 CreateRun 带走。
   * daemon 在下一个轮次边界应用（已开始的工具批不中断），故失败只记日志。
   */
  private pushLivePolicy(): void {
    if (!this.settings.livePolicySwitch) return;
    const runId = this.activeRunId;
    if (!runId || !this.isRunActive) return;
    const fields = createRunFieldsFromComposer(this.mode, this.sandboxScope);
    const picks = this.picksForActiveRun();
    void this.daemon
      .ensureClient()
      .then((client) =>
        client.setRunPolicy(
          runId,
          fields.approval_mode,
          fields.sandbox_policy,
          memoryPolicyProtoFromUi(this.memoryPolicy),
          picks
            ? {
                // 空 = 不限（全部已连接 MCP / 不限技能）；专家空 = `none`（与 CreateRun 一致：
                // 用户清空专家就是禁用 persona，而不是回到 registry 当前激活项）。
                mcp_servers: picks.connectors ?? [],
                expert: picks.experts?.length ? picks.experts.join(",") : "none",
                skills: picks.skills ?? [],
              }
            : undefined,
        ),
      )
      .catch((e: unknown) => {
        this.log.warn(`run ${runId}: SetRunPolicy failed: ${describeError(e)}`);
      });
  }

  setMemoryPolicy(memoryPolicy: UiMemoryPolicy): void {
    const changed = memoryPolicy !== this.memoryPolicy;
    this.memoryPolicy = memoryPolicy;
    this.remember({ memoryPolicy });
    this.post({ type: "memoryPolicyChanged", memoryPolicy });
    if (changed) this.pushLivePolicy();
  }

  /**
   * composer 勾选的技能 / 连接器 / 专家变化（渲染层每次改动都推一次）。
   *
   * 这些选择原本只在 CreateRun 时作为 hints / `mcp_servers` / `expert` 带走，所以运行中改
   * 完全没有效果；现在同一份选择也走 SetRunPolicy，让活跃 Run 在下一个轮次用上新能力。
   */
  setComposerPicks(
    sessionRootRunId: string,
    picks: { skills?: string[]; connectors?: string[]; experts?: string[] },
  ): void {
    this.composerPicks = {
      sessionRootRunId,
      skills: picks.skills ?? [],
      connectors: picks.connectors ?? [],
      experts: picks.experts ?? [],
    };
    this.pushLivePolicy();
  }

  /** 只有归属当前会话的选择才能进热切，否则会把另一个会话的 picks 写到本 Run 上。 */
  private picksForActiveRun(): { skills: string[]; connectors: string[]; experts: string[] } | null {
    const picks = this.composerPicks;
    if (!picks) return null;
    if (picks.sessionRootRunId !== this.activeSessionRootRunId) return null;
    return picks;
  }

  /** Cron / interval fire: new session root + CreateRun (main process; does not depend on renderer). */
  async runScheduledAutomation(msg: {
    text: string;
    mode: UiMode;
    modelId: string;
    options: import("@laji/client-core/shared/messages").SendOptions;
    sandboxScope?: UiSandboxScope;
    memoryPolicy?: UiMemoryPolicy;
  }): Promise<void> {
    this.newSession();
    // 定时任务行自己的记忆档位：daemon 的 session.proto 还没有 MemoryPolicy 字段
    // （见 run-policy.ts `UiMemoryPolicy`），这里取 main 能到达的最深落点 —— 与远端
    // `applyRemoteComposerState` 同一入口，因此会照常落盘并推 `memoryPolicyChanged`。
    if (msg.memoryPolicy !== undefined) this.setMemoryPolicy(msg.memoryPolicy);
    await this.send(msg.text, msg.mode, msg.modelId, msg.options, null, true, msg.sandboxScope);
  }

  private patchScheduledFireFailure(
    options: import("@laji/client-core/shared/messages").SendOptions,
    note: string,
  ): void {
    const jobId = options.scheduleJobId?.trim();
    if (!jobId) return;
    const fireId = options.scheduleFireId?.trim();
    if (fireId) this.host.failScheduledFire?.(jobId, fireId, note);
    else this.host.failLatestScheduledFire?.(jobId, note);
  }

  /**
   * Plan 决议后的输入框收尾：回到 Auto（Cursor 语义：Plan 交付即终点，下一个 Run 在
   * composer 当前档位下开，Build 时 Build 自己取 `this.mode`，这里只是把档位
   * 从 plan 档拨回来，避免下一个手动 send 又建出 plan Run）。
   */
  private finishPlanComposerMode(_approved: boolean): void {
    this.setMode("auto");
    this.post({ type: "modeChanged", mode: "auto" });
  }

  setToolSurface(toolSurface: UiToolSurface): void {
    this.toolSurface = toolSurface;
    this.remember({ toolSurface });
  }

  /**
   * 远端（Laji Code）改的输入框状态。
   *
   * 走与渲染器同一批 setter，所以 `remember()` 照常落盘；但 setter 本来假设「渲染器自己
   * 知道自己改了什么」而只对一些字段发 frame，远端改时必须主动补上 `modeChanged` /
   * `runPolicyChanged` / `toolSurfaceChanged`，否则 Agent 窗口的输入框不会跟随。
   * 只应用与本地不同的字段：值相同的重复应用不产生 frame、不触发落盘。
   */
  applyRemoteComposerState(state: {
    mode?: UiMode;
    toolSurface?: UiToolSurface;
    sandboxScope?: UiSandboxScope;
    memoryPolicy?: UiMemoryPolicy;
    modelId?: string;
  }): void {
    if (state.mode !== undefined && state.mode !== this.mode) {
      this.setMode(state.mode);
      this.post({ type: "modeChanged", mode: state.mode });
      this.post({ type: "runPolicyChanged", runPolicy: this.runPolicy });
    }
    if (state.toolSurface !== undefined && state.toolSurface !== this.toolSurface) {
      this.setToolSurface(state.toolSurface);
      this.post({ type: "toolSurfaceChanged", toolSurface: state.toolSurface });
    }
    if (state.sandboxScope !== undefined && state.sandboxScope !== this.sandboxScope) {
      this.setSandboxScope(state.sandboxScope);
    }
    if (state.memoryPolicy !== undefined && state.memoryPolicy !== this.memoryPolicy) {
      this.setMemoryPolicy(state.memoryPolicy);
    }
    // `setModel` 自己也发 `modelSelected`，且未变化时直接返回。
    if (state.modelId !== undefined) this.setModel(state.modelId);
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
    /** Composer 沙箱；优先于 main 内缓存，与 UI 一致再 CreateRun。 */
    sandboxScopeFromComposer?: UiSandboxScope,
    /**
     * 发送前门控的一次性模型（弹框里「换一个 / 用 auto 跑这次」）：只作用于本次 run ——
     * 不写 `this.modelId`、不 `remember`、不 post `modelSelected`，渲染器 picker 保持用户原选择。
     */
    modelOnce = false,
  ): Promise<boolean> {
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
    const unattendedScheduled = Boolean(options.scheduleJobId?.trim());
    // 分支发送要求本会话真的有在跑的任务：只看 `activeRun`（主 Run）会漏掉「主 Run 已结束、
    // 并行分支还在跑」这一档，那种情况下新任务会被当成主发送直接开跑。
    const runLive = this.hasLiveRuns();
    const parallel = !forceNewSession && options.parallel === true && runLive;
    if (this.isRunActive && !parallel && !unattendedScheduled) {
      this.notice("error", "a run is still in progress; queue the message or start multitasking");
      return false;
    }
    // 并行/多任务新增一律不插队：本会话还有运行中的任务（含并行分支）时有两种处置：
    // `daemon-held`（回滚档）以 `start_held=true` 建到 daemon 队列（真队列在 `RunGate`，见
    // laji-runtime），等运行中的任务**全部**结束才放行；`client-queue`（默认）**不建 run**，
    // 由主进程自己持有这条发送意图，放行时才 CreateRun。
    // 没有任何运行中的任务时 `parallel` 已是 false，照常直接开跑。
    // 见 docs/design/parallel-queue-client-side.md。
    const clientQueue = this.parallelQueueMode() === "client-queue";
    const holdRun = parallel && !clientQueue;
    const rejectNoSlot = parallel && clientQueue;
    const root = this.workspaceRoot;
    if (!root) {
      this.notice("error", "select a workspace first: the agent needs a workspace root");
      if (options.scheduleJobId?.trim()) {
        this.patchScheduledFireFailure(options, "no_run");
      }
      return false;
    }
    // 忙时的并行发送（渲染器带 `queueIfBusy`）：排队期零 run —— 不发任何 CreateRun、
    // 也不落任何记录，只把这条「发送意图」压进主进程待发队列并推快照；输入框由渲染器清空。
    // 真正的 CreateRun 推迟到放行（面板「立即开始」或运行中任务全部结束），那样排队项
    // 取消/编辑才不会在时间线上长出一行。见 docs/design/parallel-queue-client-side.md。
    if (parallel && clientQueue && options.queueIfBusy === true) {
      // 去掉 `queueIfBusy`：放行时会用这条 options 再调一次 send，留着它会再次入队。
      const queuedOptions: SendOptions = { ...options };
      delete queuedOptions.queueIfBusy;
      const intentId = `intent-${(this.parallelQueueIntentSeq += 1)}`;
      this.parallelQueue.push({
        kind: "intent",
        id: intentId,
        text: rawText,
        mode,
        modelId,
        options: queuedOptions,
        sessionRootRunId: this.activeSessionRootRunId,
        workspaceRoot: root,
        sandboxScope: sandboxScopeFromComposer,
        enqueuedAtMs: Date.now(),
      });
      this.postParallelQueue();
      this.log.info(`parallel intent queued (${intentId}): ${this.parallelQueue.length} waiting, a run is still active`);
      // 入队与放行之间存在竞态：`runLive` 判定之后、意图落队之前，最后一个运行中的
      // 任务可能刚好终态（事件先落地、入队在后）。此后再没有任何 run 结束事件来唤醒
      // drain，意图就会永远挂在队列里（空闲却显示「N 条排队」）。入队后补一次空闲
      // 检查：真没任务在跑就直接放行队首。
      if (!this.hasLiveRuns()) this.drainParallelQueue(this.activeSessionRootRunId);
      return true;
    }
    if (sandboxScopeFromComposer !== undefined) {
      this.setSandboxScope(sandboxScopeFromComposer);
    }
    this.setMode(mode);
    // 一次性选择不能走 `setModel`：那会把「这次用 X」写成持久选择，还会 post `modelSelected`
    // 让渲染器 picker 跳到 X，而用户看到的应该仍是自己原来的选择。
    if (!modelOnce) this.setModel(modelId);
    // The effective model may differ from the selection: a `profile:` name the daemon cannot
    // resolve is repaired, or downgraded to `auto`, before the request is built. See
    // `ensureSelectedProfileLoaded`.
    const model = await this.resolveSendModel(modelId, modelOnce);

    const parsed = parsePrompt(rawText);
    const editor = this.editor;
    const explicitPaths = explicitPathsForWire(parsed);
    const hasSkills = (options.skills?.length ?? 0) > 0;
    const hasConnectors = (options.connectors?.length ?? 0) > 0;

    for (const wire of skillWirePaths(options.skills ?? [])) {
      if (!explicitPaths.includes(wire)) explicitPaths.push(wire);
    }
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
      if (options.scheduleJobId?.trim()) {
        this.patchScheduledFireFailure(options, "no_run");
      }
      return false;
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
        open_files: options.attachActiveFile && editor.path ? [editor.path] : [],
        explicit_paths,
        media: media.length > 0 ? media : undefined,
        selections,
        diagnostics: [],
        terminals: [],
        ui_locale: this.settings.locale,
      },
      budget: {
        max_tool_calls: this.settings.maxToolCalls,
        max_output_tokens: this.settings.maxOutputTokens,
        max_wall_seconds: this.settings.maxWallSeconds,
      },
      model: modelSpecForCreateRun(
        model.id,
        model,
        // 思考档位解析顺序：该模型自己的覆盖 → 用户所选模型的覆盖（内置模型回退到 auto
        // 时，落在实际运行的 profile 上）→ 全局档位 → 默认极速。不支持推理的模型不发
        // 该字段（沉默优于猜错；daemon 侧还有 supports_reasoning 二次兜底）。
        this.modelEfforts.get(model.id) ??
          // 一次性模型时 `this.modelId` 是用户 picker 里的另一个模型，读它就是张冠李戴。
          (modelOnce ? undefined : this.modelEfforts.get(this.modelId)) ??
          (model.supportsReasoning === true
            ? (this.globalEffort ?? DesktopSessionController.DEFAULT_MODEL_EFFORT_BUDGET)
            : undefined),
        // 上下文窗口同理：先看实际运行的模型，再回退到所选模型（daemon 有 min-guard 只允许选小）。
        this.modelContexts.get(model.id) ?? (modelOnce ? undefined : this.modelContexts.get(this.modelId)),
      ),
      parent_run_id: parentRunId ?? "",
      // 分叉：历史取自该 Run，但本次不挂到原会话（parent_run_id 仍空）。
      ...(this.pendingForkFromRunId && this.activeSessionRootRunId === null
        ? { fork_from_run_id: this.pendingForkFromRunId }
        : {}),
      ...createRunFieldsFromComposer(mode, this.sandboxScope),
      // Composer 记忆档位随 Run 下发；缺省（inherit）由 daemon 跟随 config.toml 默认。
      memory_policy: memoryPolicyProtoFromUi(this.memoryPolicy),
      tool_surface: isCompanionSpacePath(
        this.workspaceRoot,
        path.join(app.getPath("userData"), PET_SPACE_DIR_NAME),
      )
        ? TOOL_SURFACE_COMPANION_PROTO
        : toolSurfaceToProto(this.toolSurface),
      mcp_servers: options.connectors?.length ? options.connectors : undefined,
      // Per-run expert selection wins: non-empty = delegation catalog of exactly those
      // experts (comma-joined; agentd parses "a,b"), empty = "none". Absent = legacy
      // single-expert / global registry behavior (automation jobs without expert picks).
      expert:
        options.experts !== undefined
          ? options.experts.length > 0
            ? options.experts.join(",")
            : "none"
          : options.expert === null
            ? "none"
            : options.expert?.trim()
              ? options.expert.trim()
              : (this.settings.resolveCreateRunExpert?.() ?? ""),
      ...(options.scheduleJobId?.trim()
        ? { schedule_job_id: options.scheduleJobId.trim() }
        : {}),
      start_held: holdRun,
      // `client-queue`：无名额时既不执行也不入队、更不落 run 记录，直接失败。
      ...(rejectNoSlot ? { reject_when_no_slot: true } : {}),
    };

    this.post({ type: "sending", active: true });
    let client: DaemonClient;
    let runId: string;
    try {
      if (this.daemon.connection.status !== "connected") {
        await this.daemon.recoverConnection();
      }
      client = await this.daemon.ensureClient();
      const res = await client.createRun(req);
      runId = res.run_id;
      const forkedFrom = this.pendingForkFromRunId;
      this.pendingForkFromRunId = null;
      if (forkedFrom !== null) this.bindForkWorktree(runId);
    } catch (e) {
      this.post({ type: "sending", active: false });
      const text = describeError(e);
      this.log.error(`CreateRun failed: ${text}`);
      if (rejectNoSlot && explainError(e).code === "FAILED_PRECONDITION") {
        // 名额已满是预期结果：daemon 侧没落任何 run。这里返回 false（而不弹「启动失败」），
        // 由调用方把这条留在待发队列里；放行路径会提示「名额释放后自动开始」。
        return false;
      }
      this.notice("error", text);
      if (options.scheduleJobId?.trim()) {
        const jobId = options.scheduleJobId.trim();
        const fireId = options.scheduleFireId?.trim();
        if (fireId) this.host.failScheduledFire?.(jobId, fireId, "create_run_failed");
        else this.host.failLatestScheduledFire?.(jobId, "create_run_failed");
      }
      if (isDaemonTransportFailure(e)) {
        void this.daemon.handleTransportFailure(text);
      }
      return false;
    }
    this.post({ type: "sending", active: false });

    const scheduleJobId = options.scheduleJobId?.trim() || null;
    const meta: RunMeta = {
      runId,
      prompt: parsed.text,
      parentRunId,
      mode,
      modelId: model.id,
      explicitPaths: mergeRunDisplayAttachmentPaths(explicit_paths, media.map((m) => m.path)),
      openFilesCount: options.attachActiveFile && editor.path ? 1 : 0,
      selection: selectionMeta,
      createdAtMs: Date.now(),
      replay: false,
      parallel,
      ...(scheduleJobId ? { scheduleJobId } : {}),
    };
    if (holdRun) {
      // Daemon-held queued run: no timeline row yet (the queue row represents it),
      // but the stream is open from the start so `onRunEvent` sees the first
      // non-created status and materializes the row (see `materializeQueuedRun`).
      this.parallelQueue.push({
        kind: "held",
        id: runId,
        text: rawText,
        mode,
        modelId,
        options,
        sessionRootRunId: composedInSessionRootRunId ?? this.activeSessionRootRunId,
        workspaceRoot: root,
        meta,
        sandboxScope: sandboxScopeFromComposer,
        enqueuedAtMs: Date.now(),
      });
      this.postParallelQueue();
      this.log.info(`parallel task queued on daemon (${runId}): ${this.parallelQueue.length} waiting, a run is still active`);
      this.notice("info", `parallel task queued: ${this.parallelQueue.length} waiting (starts when running tasks finish)`);
      this.startStream(client, runId, 0);
      return true;
    }
    if (scheduleJobId) {
      this.host.pinHiddenAutomationRun?.(runId);
      const fireId = options.scheduleFireId?.trim();
      this.host.attachScheduledJobRun?.(scheduleJobId, runId, fireId || undefined);
    }
    const fromDraft = this.sessionView.phase === "draft";
    const entry = this.timeline.commitCreatedRun(runId, root, { type: "runCreated", run: meta });
    // 草稿里打开的文件跟着这条消息落到它变成的那个会话上，否则首条发送后 chip 会凭空消失。
    if (fromDraft) this.adoptDraftEditorContext(entry.sessionRootRunId);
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
      `run ${runId} created (mode=${mode}, model=${model.id || "daemon default"}, parent=${parentRunId ?? "-"}, files=${explicitPaths.length}, selection=${selectionMeta ? "yes" : "no"})`,
    );
    this.startStream(client, runId, 0);
    // 仅在新会话创建成功后请求一次。回调捕获原工作区和根 id，切换会话不影响归属。
    if (
      this.host.applySuggestedTitle && !parentRunId && !parallel && !scheduleJobId &&
      !req.fork_from_run_id && req.mode !== "RUN_MODE_INLINE" && (parsed.text.trim() || hasMedia)
    ) {
      const locale = this.settings.locale;
      const fallback = parsed.text.trim() ? "" : (locale.startsWith("zh") ? "图片会话" : "Image conversation");
      void client.suggestSessionTitle(runId, hasMedia, locale)
        .catch(() => "")
        .then((title) => {
          const label = title.trim() || fallback;
          if (label) this.host.applySuggestedTitle?.(root, runId, label);
        })
        .catch(() => this.log.warn(`could not save session title for ${runId}`));
    }
    return true;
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
          this.noteActiveSessionForDefer(entry.sessionRootRunId);
          this.startStagedReplay(client, streamRunIds, entry.conversation, entry.sessionRootRunId);
          this.registerHeldQueuedRuns(client, streamRunIds, entry.sessionRootRunId);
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

  private startStream(
    client: DaemonClient,
    runId: string,
    afterSeq: number,
    onSettled?: () => void,
    historyGrace = false,
  ): void {
    this.runStreams.get(runId)?.cancel();
    const gen = (this.runStreamGen.get(runId) ?? 0) + 1;
    this.runStreamGen.set(runId, gen);
    this.clearRunEventMode(runId);
    if (historyGrace) {
      // Opened as history: whatever the daemon already stored for this turn comes first, and that
      // part cannot change any more. Read it under the replay cadence, then release the run to the
      // live beat — otherwise the fixed 40 ms heartbeat turns stored rows into a batch per frame
      // and the session grows in front of the user instead of opening.
      this.runEventModes.set(runId, "replay");
      this.runEventGraceTimers.set(
        runId,
        setTimeout(() => {
          this.runEventGraceTimers.delete(runId);
          if (!this.runEventModes.has(runId)) return;
          this.runEventModes.set(runId, "live");
          this.runEventPost.flushRun(runId);
        }, OPEN_HISTORY_GRACE_MS),
      );
    } else {
      // Resolved once per subscription, not per event: see `initialFlushMode`.
      this.runEventModes.set(runId, this.initialFlushMode(runId, afterSeq));
    }
    const stream = client.streamRun(runId, afterSeq, {
      onEvent: (raw) => this.onRunEvent(runId, raw, gen),
      onEnd: () => {
        this.runStreamsRestarted.delete(runId);
        this.reconnectInFlight.delete(runId);
        // 诊断（临时）：一轮历史是不是真的读完了。
        this.log.info(`[hist] settled ${runId.slice(0, 8)}`);
        this.clearRunEventMode(runId);
        // Deliver the tail of a replayed turn before its terminal frame: the renderer then paints
        // the whole turn once, and the opening session stops chasing batch by batch.
        this.runEventPost.flushRun(runId);
        onSettled?.();
        void this.onStreamEnded(runId, null);
      },
      onError: (err) => {
        this.reconnectInFlight.delete(runId);
        this.clearRunEventMode(runId);
        this.runEventPost.flushRun(runId);
        onSettled?.();
        void this.onStreamEnded(runId, describeError(err));
      },
    });
    this.runStreams.set(runId, stream);
    this.fireActive(this.isRunActive);
  }

  /**
   * Staged session replay: the newest turns open immediately (that is what the user came to
   * see, and a live turn must subscribe before it misses bus events), while older finished
   * turns replay in the background with bounded concurrency.
   *
   * Opening `StreamRun(0)` for every turn at once is what made long sessions freeze the app
   * and starve the daemon: dozens of full-history replays land simultaneously on the SQLite
   * connection. Arrival order across runs is irrelevant — `SessionLoader` seeds every run
   * into the skeleton in chain order and events fill their run by `runId` — so deferring the
   * head of the chain cannot scramble turn order.
   */
  private startStagedReplay(
    client: DaemonClient,
    runIds: string[],
    conversation?: ConversationState,
    sessionRootRunId?: string,
  ): void {
    // A finished turn's history is one visible event on screen: it lands all at once. Replaying
    // several of them at the same time interleaves those events, and the timeline — plus the turn
    // navigation derived from it — jumps between turns while each one fills in. The immediate
    // window therefore stays small and the rest of the chain replays strictly in order: a little
    // more wall clock for a session that reads like a document instead of a race.
    const lazy = this.lazyHistoryEnabled();
    // 懒加载开启时只开最新一轮：其余轮次留给滚动到底部/点击轮次导航条按需取。这是「打开一个 25 轮 /
    // 18 万事件的会话」从几十秒降到一两轮的关键开关。
    const immediateTail = lazy ? this.immediateHistoryTurns() : HISTORY_IMMEDIATE_TAIL;
    const backgroundConcurrency = lazy ? 2 : 4;
    // While a batch of stored turns is being read, replayed rows are dropped and the reduced
    // timeline is posted once at the end. Measured on this workspace's 25-turn / 182k-event session,
    // shipping those rows — even as multi-thousand-row frames — is what kept a frame over a second
    // of paint. Live turns are unaffected: their rows must keep flowing.
    this.runEventPost.holdReplay();
    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    let batchReleased = false;
    let replayBatch = 0;
    const releaseReplayBatch = (): void => {
      if (batchReleased) return;
      batchReleased = true;
      if (batchTimer !== null) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      // 先发整份时间线，再放开缓冲。顺序不能反：按住期间攒下的实时行会在 release 时一次性出去，
      // 若它们先到，屏幕上又会是「最新那轮已经长出来、历史还空着」——正是这次要消掉的样子。
      this.timeline.postFocused();
      this.runEventPost.releaseReplay();
    };
    // A batch may not hold forever. A subscription that never settles — a run parked between the
    // daemon and the bus, a stream the daemon keeps open — would otherwise leave every finished
    // turn suppressed and the pane showing only whatever happens to be live (which is exactly how a
    // *running* session reopened to nothing but its "thinking" line).
    batchTimer = setTimeout(releaseReplayBatch, REPLAY_BATCH_MAX_HOLD_MS);
    const endReplayBatch = (): void => {
      replayBatch -= 1;
      if (replayBatch === 0) releaseReplayBatch();
    };
    const openRun = (id: string, onSettled?: () => void): void => {
      const terminal = this.initialFlushMode(id, 0) === "replay";
      if (terminal) replayBatch += 1;
      this.startStream(
        client,
        id,
        0,
        () => {
          onSettled?.();
          // Decrement last: `onSettled` may open the next turn, and releasing in between would
          // ship that turn's rows after all.
          if (terminal) endReplayBatch();
        },
        // Opened as history, so the rows already stored for this turn read as history even while
        // the turn itself is still executing.
        !terminal,
      );
    };
    const statusById = new Map(conversation?.runs.map((r) => [r.runId, r.status] as const) ?? []);
    // A run the daemon did not classify stays subscribed: bus events published without a subscriber
    // are dropped, and only the newest turns are expected to be live — do not bet on it.
    const readsAsHistory = (id: string): boolean => {
      const status = statusById.get(id);
      if (status !== undefined) return isTerminalStatus(status);
      return this.initialFlushMode(id, 0) === "replay";
    };
    // The immediate window counts **finished** turns, not run slots. Slicing by run count did not:
    // the newest run of a session that is still executing is the live one, so a one-run window
    // subscribed that run alone, left every finished turn behind it deferred, and the live turn
    // painted before any history existed — 思考/explore streaming over an empty column, with the
    // history only arriving once scrolling asked for it.
    const finishedIds = runIds.filter(readsAsHistory);
    const liveIds = runIds.filter((id) => !readsAsHistory(id));
    const immediate = new Set<string>([...liveIds, ...finishedIds.slice(-immediateTail)]);
    const deferredIds = runIds.filter((id) => !immediate.has(id));
    // 诊断（临时）：开屏只订哪几轮、推迟了哪几轮，是「历史不显示」定位的第一手依据。
    this.log.info(
      `[hist] open root=${(sessionRootRunId ?? "-").slice(0, 8)} chain=${runIds.length} lazy=${lazy} finished=${finishedIds.length} live=${liveIds.length} immediate=${immediate.size} deferred=${deferredIds.length}`,
    );
    for (const id of immediate) openRun(id);
    if (deferredIds.length === 0) {
      if (replayBatch === 0) releaseReplayBatch();
      return;
    }
    // 懒加载历史（设置 → 对话 → 显示）：更早的已结束轮次不在这里并行回放，留给渲染端滚到
    // 顶部时按需补（`loadOlderTurns`）。活着的 run 仍必须立即订阅：总线事件没有订阅者就丢。
    //
    // 立即窗口已经含了最新的几轮**已结束**轮次，所以屏幕上方有历史，只是只到一屏：延迟掉的
    // 是「视口以外」而不是「全部」。有 live run 就整条链并行回放那个例外反而有害——批次闸门
    // 在等这些回放，于是一打开就先看到实时那行在流，历史慢慢往外冒。
    if (sessionRootRunId && lazy) {
      this.seedDeferredChain(sessionRootRunId, deferredIds);
      this.postHistoryDeferred(sessionRootRunId);
      // Nothing left to read in this batch: do not leave the hold up, or every later session would
      // still be shipping nothing.
      if (replayBatch === 0) releaseReplayBatch();
      return;
    }
    if (sessionRootRunId) {
      this.clearDeferredChain(sessionRootRunId);
      this.postHistoryDeferred(sessionRootRunId);
    }
    // Fill from the newest end backwards. The reader lands on the newest turns, so any gap in the
    // column above the viewport is what looks like missing content; opening the oldest turn first
    // leaves exactly that gap while the whole body of history is still on its way in.
    let next = deferredIds.length;
    let active = 0;
    const launchNext = (): void => {
      while (active < backgroundConcurrency && next > 0) {
        const id = deferredIds[--next]!;
        active += 1;
        openRun(id, () => {
          active -= 1;
          launchNext();
        });
      }
    };
    launchNext();
    if (replayBatch === 0) releaseReplayBatch();
  }

  /**
   * 打开会话时立即加载的**已结束**轮数（设置 → 对话 → 显示，默认 `LAZY_IMMEDIATE_TAIL`）。
   *
   * 调大 = 首屏上方更满，但闸门要等更多轮读完才放行（4 秒上限兜底）；调小 = 更快见到画面。
   */
  private immediateHistoryTurns(): number {
    const raw = this.host.desktopSettings().conversationImmediateTurns;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return LAZY_IMMEDIATE_TAIL;
    return Math.min(8, Math.max(1, Math.round(raw)));
  }

  /** 并行任务排队归属（`desktopSettings().parallelQueueMode`，默认 `client-queue`）。 */
  private parallelQueueMode(): "client-queue" | "daemon-held" {
    return this.host.desktopSettings().parallelQueueMode === "daemon-held" ? "daemon-held" : "client-queue";
  }

  private lazyHistoryEnabled(): boolean {
    // On by default. Replaying every turn of a long session when it opens is what made a session
    // take the better part of a minute: this one carries 182k stored events / 36 MB, of which only
    // the newest turns are ever on screen. Deferring the head of the chain and replaying a turn when
    // the reader scrolls back to it is the whole point of the setting, so only an explicit `false`
    // opts out — a profile that predates the setting keeps the fast path.
    return this.host.desktopSettings().conversationLazyHistory !== false;
  }

  /**
   * 告诉渲染端哪些轮次是**被推迟**的（还没要），而不是**正在路上**的。
   *
   * 两者在投影里长得一模一样（`replay` 且 `lastSeq === 0`），而滚动保持不能去等一份没人请求过的
   * 历史。清单由主机拥有，每次变化整体重发；渲染端拿到后整体替换。
   *
   * 清单是**每读者**的：两个窗口看同一个会话，A 补过的轮次不该从 B 的待补清单里消失。所以这里
   * 按读者逐个投递，而不是发一次广播（广播会让后到的窗口覆盖掉先到的那份）。
   */
  private postHistoryDeferred(sessionRootRunId: string | null): void {
    if (sessionRootRunId === null) {
      this.post({ type: "historyDeferred", runIds: [] });
      return;
    }
    for (const reader of this.readersOf(sessionRootRunId)) {
      this.postHistoryDeferredTo(reader, sessionRootRunId);
    }
  }

  /** 当前所有把 `sessionRootRunId` 当「我在看的会话」的读者；没人认领时只算主窗口。 */
  private readersOf(sessionRootRunId: string): ReaderId[] {
    const out: ReaderId[] = [];
    for (const [reader, root] of this.readerSessions) {
      if (root === sessionRootRunId) out.push(reader);
    }
    if (out.length === 0) out.push(PRIMARY_READER);
    return out;
  }

  /**
   * 渲染端自报「我现在在看哪个会话」。编辑器窗口 `bootstrap: "sync"` 不与主进程做 activate 握手，
   * 没有这一步主进程就永远不知道它也在读这条会话，它的补历史请求只能落到主窗口那一份队列上。
   */
  setReaderSession(reader: ReaderId, sessionRootRunId: string | null): void {
    if (sessionRootRunId === null) {
      this.readerSessions.delete(reader);
      return;
    }
    this.readerSessions.set(reader, sessionRootRunId);
    // 这个窗口第一次加入某条会话：给它一份和主窗口不同的前缀链（主窗口已经补过的轮次不算它读过）。
    if (!this.deferredFullChain.has(deferKey(reader, sessionRootRunId))) {
      const full = this.deferredFullChain.get(deferKey(PRIMARY_READER, sessionRootRunId));
      if (full) {
        this.deferredFullChain.set(deferKey(reader, sessionRootRunId), [...full]);
        this.deferredHeadRuns.set(deferKey(reader, sessionRootRunId), [...full]);
      }
    }
    this.postHistoryDeferred(sessionRootRunId);
  }

  /** 记录本次激活的会话根（老路径：渲染端不自报身份时按主窗口算）。 */
  private noteActiveSessionForDefer(sessionRootRunId: string | null): void {
    this.activeSessionRootForDefer = sessionRootRunId;
    if (sessionRootRunId !== null) this.readerSessions.set(PRIMARY_READER, sessionRootRunId);
  }

  /** 为这条会话的**每个**读者登记同一份延迟链（回放共享，账各自记）。 */
  private seedDeferredChain(sessionRootRunId: string, deferredIds: readonly string[]): void {
    const readers = new Set<ReaderId>([PRIMARY_READER, ...this.readersOf(sessionRootRunId)]);
    for (const reader of readers) {
      const key = deferKey(reader, sessionRootRunId);
      this.deferredFullChain.set(key, [...deferredIds]);
      this.deferredHeadRuns.set(key, [...deferredIds]);
    }
  }

  /** 这条会话的延迟链作废（整条链并行回放的路径，或会话被丢弃）。 */
  private clearDeferredChain(sessionRootRunId: string): void {
    for (const reader of new Set<ReaderId>([PRIMARY_READER, ...this.readersOf(sessionRootRunId)])) {
      const key = deferKey(reader, sessionRootRunId);
      this.deferredFullChain.delete(key);
      this.deferredHeadRuns.delete(key);
    }
  }

  /** 一条会话的延迟链全清（会话删除）。 */
  private dropDeferredChainAll(sessionRootRunId: string): void {
    for (const key of [...this.deferredFullChain.keys()]) {
      if (key.startsWith(`${PRIMARY_READER}\u0000${sessionRootRunId}`) || key.endsWith(`\u0000${sessionRootRunId}`)) {
        this.deferredFullChain.delete(key);
        this.deferredHeadRuns.delete(key);
      }
    }
    for (const [reader, root] of [...this.readerSessions]) {
      if (root === sessionRootRunId) this.readerSessions.delete(reader);
    }
  }

  /**
   * 帧字节约束挤掉的轮次重新登记为「延迟轮次」。
   *
   * 清空行的轮次在渲染端就是「没读过的一轮」，而 `historyDeferred` 是它去补的唯一许可：滚到
   * 相邻行和点轮次导航条都只对清单里的 id 生效。不登记的话，那一轮会永久空着。挤掉的总是延迟
   * 头**之后**的轮次，所以接在末尾（清单约定最旧在前）。
   *
   * 清行是**这一帧**里的事，而帧是广播的：所有读者都收到了同一份被裁掉行的帧，所以这条会话的
   * 每个读者都要登记（否则先补完的窗口不会重新要，另一个窗口就永远空着）。
   */
  private markRunsDeferredByBudget(sessionRootRunId: string | null, runIds: readonly string[]): void {
    if (sessionRootRunId === null || runIds.length === 0) return;
    const suffix = `\u0000${sessionRootRunId}`;
    // 没有登记过链的会话（例如本轮才建出来、从没走过 activate）也要有账本：主窗口按下，等它来要。
    const keys = [...this.deferredFullChain.keys()].filter((k) => k.endsWith(suffix));
    if (keys.length === 0) keys.push(deferKey(PRIMARY_READER, sessionRootRunId));
    const dropped = new Set(runIds);
    let changed = false;
    for (const key of keys) {
      const chain = this.deferredFullChain.get(key) ?? [];
      const head = this.deferredHeadRuns.get(key) ?? [];
      const merged = [...head.filter((id) => !dropped.has(id)), ...runIds];
      if (merged.length === head.length) continue;
      this.deferredHeadRuns.set(key, merged);
      // 链本身也要收下这些轮次，否则游标推进时算不对「还剩多少」。
      const add = runIds.filter((id) => !chain.includes(id));
      if (add.length > 0) this.deferredFullChain.set(key, [...chain, ...add]);
      changed = true;
    }
    if (changed && sessionRootRunId === this.activeSessionRootRunId) this.postHistoryDeferred(sessionRootRunId);
    this.log.info(
      `[hist] budget deferred n=${runIds.length} root=${sessionRootRunId.slice(0, 8)}`,
    );
  }

  /**
   * 按需回放**指定的一轮**（懒加载下点击轮次导航条、或滚到紧邻的那一轮）。
   *
   * `loadOlderTurns` 从最新的一端成批补，适合滚动；点击针对的是用户指定的那一轮，可能落在链中间
   * ——所以先把它从延迟表里摘掉（连带把新清单推给渲染端，否则那一轮仍被当成「没要的」），再开它的
   * 历史流。已经物化过或已在流上的轮次直接返回，不重开。
   *
   * 「已经物化过」只能拿**不在延迟表里**这个事实当依据（见 `wasDeferred`）：延迟表里的轮次在渲染端
   * 是「没读过、没有行」，而主机自己的投影里可能还留着行 —— 帧字节预算只作用在**发出去的帧**上
   * （`buildSnapshotWithPages`），行本身留在注册表里。此时按 `lastSeq > 0` 提前返回，等于既不重放
   * 也不补帧，那一轮就永远停在「会话加载中…」的占位上。
   */
  private loadRun(runId: string, reader: ReaderId = PRIMARY_READER): void {
    if (!runId) return;
    const root = this.timeline.sessionRootForRun(runId) ?? this.readerSessions.get(reader) ?? this.activeSessionRootRunId;
    const key = root ? deferKey(reader, root) : null;
    const pending = key ? this.deferredHeadRuns.get(key) : undefined;
    let wasDeferred = false;
    if (key && pending) {
      const idx = pending.indexOf(runId);
      wasDeferred = idx >= 0;
      if (idx >= 0) pending.splice(idx, 1);
      if (pending.length === 0) this.deferredHeadRuns.delete(key);
      // 只对这个读者重推清单 —— 它补到了，别的窗口还没读过。
      if (root) this.postHistoryDeferredTo(reader, root);
    }
    if (this.runStreams.has(runId)) return;
    const run = normalizeConversationState(this.conversationForRun(runId).conversation).runs.find(
      (r) => r.runId === runId,
    );
    // 子智能体的 run 不一定还在会话里（历史会话只播种了对话轮次）：先收养，否则回放回来的
    // 事件没有可落的行，产物账本就永远看不到这一轮里的写盘调用。
    if (!run) void this.adoptOrphanRun(runId);
    // 不在延迟表里 = 这一轮的行早就发给了渲染端（或是本面板自己跑出来的），重放全量只会被它的
    // 幂等闸门逐条丢掉；延迟表里的一律重读，`initialFlushMode` 会让终态轮次按回放节奏一次成帧。
    //
    // 例外：**别的读者**还在等这一轮。共享投影里 `lastSeq > 0` 只说明行在主机手里，不代表这个
    // 窗口见过；此时那个读者刚把它从自己的延迟表里摘掉，必须真的回放一次（`startStream` 的幂等
    // 闸门会让重复行落地即丢，代价只是空跑一遍）。
    if (!wasDeferred && run && run.lastSeq > 0 && !this.otherReaderAwaits(runId, reader)) return;
    void this.daemon
      .ensureClient()
      .then((client) => this.startStream(client, runId, 0))
      .catch((e: unknown) => {
        this.log.warn(`load run ${runId} failed: ${describeError(e)}`);
      });
  }

  /** 除 `reader` 之外，是否还有读者把这一轮记在待补清单里。 */
  private otherReaderAwaits(runId: string, reader: ReaderId): boolean {
    for (const [key, head] of this.deferredHeadRuns) {
      const at = key.lastIndexOf("\u0000");
      if (at <= 0) continue;
      if (key.slice(0, at) === reader) continue;
      if (head.includes(runId)) return true;
    }
    return false;
  }

  /**
   * 只给某一个读者推它的延迟清单（另一个读者刚补完某轮时用）。
   *
   * 全员广播会顺手用「先到的那个读者」的清单覆盖掉别人的：广播是同一个消息对象，所有窗口都拿
   * 同一份 runIds —— 那正是两个窗口互相蚀掉对方未读轮次的成因。
   */
  private postHistoryDeferredTo(reader: ReaderId, sessionRootRunId: string): void {
    this.host.postTo(reader === PRIMARY_READER ? undefined : editorReaderId(reader), {
      type: "historyDeferred",
      runIds: [...(this.deferredHeadRuns.get(deferKey(reader, sessionRootRunId)) ?? [])],
    });
  }

  /**
   * 懒加载历史：补一批更早的轮次。渲染端滚到会话顶部（或会话短到根本没有滚动条）时请求。
   * 每次都从剩下里**最新**的一端取：紧贴当前视口上方的那一轮先补齐，继续上滚再补再早的。
   *
   * 清单是**每读者**的（`deferKey`）：两个窗口各自滚各自的，谁也不该替对方决定「补到哪了」。
   * 回放本身仍然共享 —— `startStream` 对同一轮不会开第二条流。预算把老轮次重新挤回清单时它们
   * 接在**尾部**（清单尾=最老），下一次上滚自然再补，所以直接 splice 尾部即可，不需要游标。
   */
  private loadOlderTurns(reader: ReaderId = PRIMARY_READER): void {
    const root = this.readerSessions.get(reader) ?? this.activeSessionRootForDefer;
    if (root === null) return;
    const key = deferKey(reader, root);
    const pending = this.deferredHeadRuns.get(key);
    if (!pending || pending.length === 0) {
      this.deferredHeadRuns.delete(key);
      return;
    }
    // 一次两轮：滚动一下就有内容进来，又不至于一次开太多 StreamRun 压住 daemon。
    const perRequest = 2;
    const batch = pending.splice(Math.max(0, pending.length - perRequest), perRequest);
    // 诊断（临时）：老轮次的按需补确实被请求了吗。
    this.log.info(
      `[hist] pull reader=${reader} n=${batch.length} remaining=${pending.length} ids=${batch.map((id) => id.slice(0, 8)).join(",")}`,
    );
    if (pending.length === 0) this.deferredHeadRuns.delete(key);
    this.postHistoryDeferredTo(reader, root);
    void this.daemon
      .ensureClient()
      .then((client) => {
        for (const runId of batch) {
          if (this.runStreams.has(runId)) continue;
          this.startStream(client, runId, 0);
        }
      })
      .catch((e: unknown) => {
        this.log.warn(`lazy history replay failed: ${describeError(e)}`);
      });
  }

  private cancelAllRunStreams(): void {
    for (const s of this.runStreams.values()) s.cancel();
    this.runStreams.clear();
    this.runEventModes.clear();
  }

  /**
   * Proto events with no mappable payload must still advance `lastSeq`, otherwise
   * the next event triggers seq-gap reconnect loops (e.g. skipped audit at seq 3, live at seq 4).
   */
  private ackUnmappedRunEvent(runId: string, raw: RunEventProto): void {
    const seq = Number(raw.event_seq);
    if (!Number.isFinite(seq) || seq <= 0) return;
    const sessionKey = this.timeline.sessionRootForRun(runId);
    if (!this.sessionHasRun(sessionKey, runId)) return;
    const logKey = `${runId}\0${seq}`;
    if (!this.unmappedEventLogged.has(logKey)) {
      this.unmappedEventLogged.add(logKey);
      this.log.info(`run ${runId}: event ${seq} has no mappable payload; advancing seq cursor`);
    }
    try {
      this.timeline.applyRunAction(runId, {
        type: "runEvent",
        runId,
        event: {
          kind: "unknown",
          payloadName: "_unmapped",
          detailJson: "",
          seq,
          timestampMs: Number(raw.timestamp_ms) || 0,
        },
      });
    } catch (e) {
      this.log.error(`run ${runId}: ack unmapped event ${seq} failed: ${describeError(e)}`);
    }
  }

  private onRunEvent(runId: string, raw: RunEventProto, streamGen?: number): void {
    if (streamGen !== undefined && this.runStreamGen.get(runId) !== streamGen) {
      return;
    }
    const ev = normalizeRunEvent(raw);
    if (!ev) {
      this.ackUnmappedRunEvent(runId, raw);
      return;
    }
    const sessionKey = this.timeline.sessionRootForRun(runId);
    if (!this.sessionHasRun(sessionKey, runId)) {
      // Daemon-held queued run started (auto-drain or manual StartRun): the first
      // non-created status materializes the timeline row from its queue entry.
      if (this.isQueuedRun(runId)) {
        if (ev.kind === "status" && isTerminalStatus(ev.status)) {
          // Cancelled/removed while still queued: the run never started, so drop the
          // queue row — committing here would leave a prompt-only run in the timeline.
          this.dropQueuedRun(runId);
        } else if (ev.kind === "status" && (ev.status === "executing" || ev.status === "awaiting")) {
          // The run is not on a session yet, so this event cannot be applied to a row that
          // does not exist: carry its status into the row `materializeQueuedRun` commits.
          // Dropping it left that row at `created`, which the task hub does not count as
          // running — the queue row disappeared and「运行中」never replaced it.
          this.materializeQueuedRun(runId, ev.status);
        } else {
          this.bufferOrphanRunEvent(runId, ev);
        }
        return;
      }
      // The stream can outrun `runCreated` (plan continuation, sub-agent). `reduceConversation`
      // ignores events for unknown runs, so applying now would silently drop timeline rows;
      // hold them until the run is registered on a session.
      this.bufferOrphanRunEvent(runId, ev);
      return;
    }
    const { conversation: convForGap } = this.conversationForRun(runId);
    const runView = normalizeConversationState(convForGap).runs.find((r) => r.runId === runId);
    if (runView && runView.lastSeq > 0 && detectSeqGap(runView.lastSeq, ev.seq)) {
      if (this.reconnectInFlight.has(runId)) {
        return;
      }
      // Resume from `lastSeq`, never 0: a full replay re-sends the whole transcript, and one
      // oversized frame past the gRPC receive limit then kills the stream. Bound the attempts so a
      // persistent gap cannot reconnect forever.
      const gapAttempts = this.streamResumeAttempts.get(runId) ?? 0;
      if (gapAttempts >= MAX_STREAM_RESUME_ATTEMPTS) {
        this.log.warn(
          `run ${runId}: seq gap persists after ${gapAttempts} resumes (last=${runView.lastSeq} got=${ev.seq}); accepting event`,
        );
      } else {
        this.streamResumeAttempts.set(runId, gapAttempts + 1);
        this.emitStreamState(runId, "reconnecting", gapAttempts + 1, MAX_STREAM_RESUME_ATTEMPTS);
        this.log.warn(
          `run ${runId}: seq gap last=${runView.lastSeq} got=${ev.seq}; reconnecting stream from seq ${runView.lastSeq} (attempt ${gapAttempts + 1})`,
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
    if (focused && !this.hidesAutoAllowedApproval(runId, ev)) {
      this.post({ type: "runEvent", runId, event: ev });
    }
    if (this.streamStateRuns.delete(runId)) this.emitStreamState(runId, null);
    this.syncSubagentMirrors(runId, sessionKey);
    this.applyRunEventSideEffects(runId, ev, sessionKey);
    if (this.reconnectInFlight.has(runId)) {
      const updated = normalizeConversationState(this.conversationForRun(runId).conversation).runs.find(
        (r) => r.runId === runId,
      );
      if (updated && updated.lastSeq >= ev.seq) {
        this.reconnectInFlight.delete(runId);
      }
    }
  }

  /**
   * Non-timeline reactions to a run event (approvals, continuations, usage,
   * logging). Split out so buffered events replay with identical side effects.
   */
  private applyRunEventSideEffects(runId: string, ev: RunEvent, sessionKey: string | null): void {
    const visible = sessionKey !== null && sessionKey === this.activeSessionRootRunId;

    switch (ev.kind) {
      case "approval":
        this.rememberApprovalOwner(runId, ev.callId);
        void this.onApprovalRequested(runId, ev.callId);
        break;
      case "modeSwitchRequested":
        this.rememberApprovalOwner(runId, ev.callId);
        this.notifyModeSwitch(runId);
        break;
      case "planProposed":
        // Plan 审批也是一张可决策的卡：登记真实归属，续跑链合并视图（runId 被重写成锚点）
        // 传来的决策才能被 `resolveApprovalOwner` 纠正回续跑 run。
        this.rememberApprovalOwner(runId, ev.callId);
        this.notifyPlan(runId);
        break;
      case "questionsProposed":
        // 提问卡同理：它在续跑段也会被拼进锚点 run 那一行（`mergeContinueChainRun`），
        // 界面传来的 runId 是锚点。不登记真实归属，时间线里点「继续 / 跳过 / 选项」
        // 全部会被当成「已结束的旧卡片」静默丢弃 —— 表现就是「点了没反应」。
        this.rememberApprovalOwner(runId, ev.callId);
        this.notifyQuestions(runId);
        break;
      case "planResolved":
        // 旧 daemon 的「批准后续跑」协议已废弃：Plan 交付即终点，执行由客户端另起 Run。
        // 这里只收尾输入框档位；continuation_run_id 一律忽略。
        this.finishPlanComposerMode(ev.approved);
        this.log.info(`run ${runId}: plan ${ev.approved ? (ev.edited ? "edited and approved" : "approved") : "rejected"} (legacy event, ignored continuation)`);
        break;
      case "modeSwitchResolved":
        // `switch_mode` 已移除；只剩旧会话回放会走到这里，只记日志、不改档位、不续跑。
        this.log.info(`run ${runId}: legacy mode switch ${ev.approved ? `approved → ${ev.targetMode}` : "rejected"} (ignored)`);
        break;
      case "subagentStarted":
        this.watchSubagent(runId, ev);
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
      case "error": {
        const { conversation: conv } = this.conversationForRun(runId);
        const run = normalizeConversationState(conv).runs.find((r) => r.runId === runId);
        const historical =
          run?.replay === true ||
          (ev.code === "daemon_restarted" && run !== undefined && isTerminalStatus(run.status));
        if (!historical) {
          this.log.warn(`run ${runId}: ${ev.code}: ${ev.message}`);
        }
        break;
      }
      case "checkpointRestored":
        this.log.info(`run ${runId}: checkpoint ${ev.checkpointId} was restored (undo ${ev.undoCheckpointId})`);
        break;
      case "filesChanged":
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
    if (this.reconnectInFlight.has(runId)) return;
    this.reconnectInFlight.add(runId);
    try {
      const client = await this.daemon.ensureClient();
      this.startStream(client, runId, afterSeq);
    } catch (e) {
      this.reconnectInFlight.delete(runId);
      const err = describeError(e);
      this.log.warn(`run ${runId}: reconnect stream failed: ${err}`);
      if (!isStreamResumeRetryable(err)) {
        void this.onStreamEnded(runId, err);
      }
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
      const sessionRoot = parentRunId ? this.timeline.sessionRootForRun(parentRunId) : null;
      if (sessionRoot === null) return;
      const entry = this.timeline.get(sessionRoot);
      if (!entry) return;
      const parent = normalizeConversationState(entry.conversation).runs.find((r) => r.runId === parentRunId);
      const meta: RunMeta = {
        ...runMetaFromSummary(summary),
        modelId: parent?.modelId ?? modelIdFromProto(summary.model),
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
      if (focused && !this.hidesAutoAllowedApproval(runId, ev)) {
        this.post({ type: "runEvent", runId, event: ev });
      }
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
      // 先让界面承认「流断了、正在续」：不这样的话 chip 还挂着上一个步骤的名字，
      // 而一次两三秒的抖动会被当成会话已经死了。
      this.emitStreamState(runId, "reconnecting", resumeAttempts + 1, MAX_STREAM_RESUME_ATTEMPTS);
      // 状态条 + 时间线尾行已经是这件事的唯一出处：再弹 toast 就是同一件事在三个地方各说一遍，
      // 而三次重连会叠成三条，读起来像三个独立故障。
      const ok = await this.daemon.recoverConnection();
      if (this.disposed) return;
      if (ok && !this.runStreams.has(runId) && !isTerminalStatus(this.currentStatus(runId))) {
        try {
          const client = await this.daemon.ensureClient();
          this.notice("info", mainT(this.settings.locale, "notice.conn.resumingRun"));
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

    this.emitStreamState(runId, null);
    this.streamResumeAttempts.delete(runId);

    if (run && !wasTerminal && (error === null || !isStreamResumeRetryable(error))) {
      await this.syncRunTerminalFromDaemon(runId);
    }

    this.emitRunUpdate(runId, { type: "streamEnded", runId, error });
    if (error) this.log.error(`run ${runId}: stream error: ${error}`);
    if (wasTerminal) {
      return;
    }
    if (error !== null && isOversizedStreamMessageError(error)) {
      // The daemon can still be running: only this projection lost the stream because one frame
      // exceeded the gRPC receive limit. Marking the run failed here is what made the session look
      // "over". Keep it non-terminal and schedule a bounded resume from `lastSeq` (never 0).
      this.log.warn(`run ${runId}: oversized stream frame; scheduling resume from seq ${run?.lastSeq ?? 0}`);
      if (resumeAttempts === 0 && !this.disposed) {
        const afterSeq = run?.lastSeq ?? 0;
        this.streamResumeAttempts.set(runId, 1);
        setTimeout(() => {
          if (this.disposed || this.runStreams.has(runId)) return;
          if (isTerminalStatus(this.currentStatus(runId))) return;
          void this.reconnectRunStream(runId, afterSeq);
        }, OVERSIZED_RESUME_DELAY_MS);
      }
      return;
    }
    this.finishRun(runId);
  }

  /** When StreamRun dies on a permanent error, align UI with daemon DB if the run already ended. */
  private async syncRunTerminalFromDaemon(runId: string): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(runId);
      const dbStatus = runStatusFromProto(summary?.status);
      if (isTerminalStatus(dbStatus)) {
        this.applyRunTerminal(runId, dbStatus);
      }
    } catch (e) {
      this.log.warn(`run ${runId}: could not sync terminal status: ${describeError(e)}`);
    }
  }

  private currentStatus(runId: string) {
    return this.conversationForRun(runId).conversation.runs.find((r) => r.runId === runId)?.status ?? "unknown";
  }

  /** 会话里是否还有「运行中」的 Run（与 Composer 上「N 运行中」同一口径）。 */
  private hasLiveRuns(conv: ConversationState = this.conversation): boolean {
    return activeComposerSessionRuns(conv).length > 0;
  }

  /**
   * 时间线帧是「焦点会话换了」的唯一出口：帧发完立刻补发本会话的排队快照。
   *
   * `parallelQueued` 在渲染器侧是全局状态，不随会话帧重置；少了这一步，切到别的会话后
   * 任务面板里还挂着上一个会话的排队行（看起来像「排队中出现在别的会话里」）。
   */
  private postTimelineFrame(msg: HostToWebview): void {
    this.post(msg);
    if (msg.type === "snapshot") this.postParallelQueue();
  }

  /** Push the active session's queue snapshot to the renderer. */
  private postParallelQueue(): void {
    const items = this.parallelQueue
      // 严格按会话过滤：排队项只属于它被创建时所在的那个会话。旧写法把
      // `sessionRootRunId === null` 的项当成「处处可见」，于是 A 会话的排队行会串到 B 会话。
      .filter((q) => q.sessionRootRunId === this.activeSessionRootRunId)
      .map((q) => ({ id: q.id, prompt: q.text, enqueuedAtMs: q.enqueuedAtMs }));
    this.post({ type: "parallelQueued", items });
    this.maybeDrainIdleQueue();
  }

  /**
   * 兜底放行：本会话有排队项、却没有任何活跃 run，还走到了「展示排队」这一步 ——
   * 说明所有唤醒路径（run 终态事件、入队时空闲检查）都被错过了。典型场景：
   * 排队行属于会话 A，而终态事件只带会话 B 的 key 进 drain，head 按 owner 查找
   * 落空后静默返回，A 之后再也没有事件来唤醒它；重启后 `registerHeldQueuedRuns`
   * 复活的 daemon-held 行同理（注册时的 drain 若被当时还活着的 run 挡掉，就再无人叫醒）。
   * 在快照出口补一次放行尝试：用户一切到该会话（或任何快照刷新）就会自动开跑。
   */
  private maybeDrainIdleQueue(): void {
    if (this.parallelQueueDrainScheduled) return;
    const hasActiveSessionItems = this.parallelQueue.some(
      (q) => q.sessionRootRunId === this.activeSessionRootRunId,
    );
    if (!hasActiveSessionItems || this.hasLiveRuns()) return;
    this.parallelQueueDrainScheduled = true;
    setTimeout(() => {
      this.parallelQueueDrainScheduled = false;
      // 拍内状态可能已变化：重查活跃 run，别把刚开跑的任务挤成并行。
      if (this.parallelQueue.length > 0 && !this.hasLiveRuns()) {
        this.drainParallelQueue(this.activeSessionRootRunId);
      }
    }, 0);
  }

  /**
   * 会话空闲时放行队首（`sessionKey` = 触发本次放行的会话）。
   *
   * daemon 的 `RunGate` 也会在根 Run 全部终态后自动放行，但那条路径只看 daemon 侧的
   * active 计数；这里在客户端侧补一条同语义的放行（含「主任务刚结束」这一档），谁先生效
   * 都行 —— 后到的 `StartRun` 会拿到 NOT_FOUND，正好把本地已过期的行清掉。
   */
  private drainParallelQueue(sessionKey: string | null): void {
    if (this.parallelQueue.length === 0) return;
    // 「运行中的全部结束」才放行：还有并行分支在跑就先不抢跑。
    if (this.hasLiveRuns()) return;
    const owner = sessionKey ?? this.activeSessionRootRunId;
    const head = this.parallelQueue.find((q) => q.sessionRootRunId === owner);
    if (!head) return;
    this.startQueuedParallel(head.id);
  }

  /**
   * 排队行对账：按 daemon 里的真实状态收敛本地队列 —— 已开跑的物化成时间线行，
   * 已终态/已消失的直接丢掉。只靠 run 事件清行的话，一次丢帧或断流就会留下永远
   * 「排队中」的假行（用户点了发送却看着它不动）。
   */
  private reconcileParallelQueue(): void {
    // intent 没有 run 记录，GetRun 拿不到任何东西：只对账 daemon-held 条目。
    const items = this.parallelQueue.filter((q) => q.kind === "held");
    if (items.length === 0) return;
    void this.daemon
      .ensureClient()
      .then(async (client) => {
        for (const item of items) {
          if (!this.parallelQueue.some((q) => q.id === item.id)) continue;
          try {
            const summary = await client.getRun(item.id);
            // GetRun 可能拿不到记录（还没落库 / 已被清）：status 会退化成 "unknown"，
            // 不能拿它当「已开跑」，否则仍在排队的行会被提前物化并从队列里消失。
            if (!summary) continue;
            const status = runStatusFromProto(summary.status);
            if (isTerminalStatus(status)) {
              this.parallelQueue = this.parallelQueue.filter((q) => q.id !== item.id);
              this.postParallelQueue();
            } else if (status === "executing" || status === "awaiting") {
              this.materializeQueuedRun(item.id, status);
            }
          } catch {
            // GetRun 失败（连接抖动）：保留本地行，下一轮对账再说。
          }
        }
      })
      .catch((e) => this.log.warn(`parallel queue: reconcile failed: ${describeError(e)}`));
  }

  /**
   * 会话加载后把 daemon 侧还挂着的排队 run（`created`，尚未开跑）注册成排队行。
   *
   * 这些 run 不是已执行的轮次（`SessionLoader` 不再把它们种进会话骨架），而
   * `parallelQueue` 只活在主进程内：重启 / 切会话后不重建，那条任务会既不在时间线上、也不在
   * 排队列表里（用户看不到自己还没跑的任务）。真正开跑时由 `onRunEvent` 走
   * `materializeQueuedRun` 补成时间线行。
   */
  private registerHeldQueuedRuns(
    client: DaemonClient,
    runIds: readonly string[],
    sessionKey: string | null,
  ): void {
    const pending = runIds.filter((id) => !this.parallelQueue.some((q) => q.id === id));
    if (pending.length === 0) return;
    void Promise.allSettled(pending.map((id) => client.getRun(id)))
      .then((results) => {
        let added = false;
        for (const result of results) {
          if (result.status !== "fulfilled") continue;
          const summary = result.value;
          if (!summary) continue;
          const status = runStatusFromProto(summary.status);
          const started = status === "executing" || status === "awaiting";
          if (status !== "created" && !started) continue;
          if (this.parallelQueue.some((q) => q.id === summary.run_id)) continue;
          const root = summary.workspace_root || this.workspaceRoot;
          if (!root) continue;
          const meta = runMetaFromSummary(summary);
          this.parallelQueue.push({
            kind: "held",
            id: summary.run_id,
            text: summary.user_prompt,
            mode: meta.mode ?? this.mode,
            modelId: meta.modelId ?? "",
            // 从 daemon 反查回来的排队项没有本地发送选项：只有「立即开始」会用这条记录，
            // 而它只读 runId（走 daemon 的 StartRun）。
            options: { attachActiveFile: false, attachSelection: false },
            sessionRootRunId: sessionKey,
            workspaceRoot: root,
            meta,
            enqueuedAtMs: meta.createdAtMs,
          });
          added = true;
          // 注册晚于开跑：直接补成时间线行，别让它继续停在队列里。
          if (started) this.materializeQueuedRun(summary.run_id, status);
        }
        if (added) this.postParallelQueue();
        // 重启后没有任何任务在跑：按「空闲就直接跑」立刻放行这一条，别让它在队首干等
        // （这种情况下不会有终态事件来唤醒队列）。
        if (added && !this.hasLiveRuns()) this.drainParallelQueue(sessionKey);
      })
      .catch((e) => this.log.warn(`queued run discovery failed: ${describeError(e)}`));
  }

  private isQueuedRun(runId: string): boolean {
    // 只认 daemon-held 条目：意图 id 带 `intent-` 前缀，绝不会是 run 事件里的 runId。
    return this.parallelQueue.some((q) => q.kind === "held" && q.id === runId);
  }

  /** Queued run vanished before starting (removed/cancelled): drop the queue row only. */
  private dropQueuedRun(runId: string): void {
    const next = this.parallelQueue.filter((q) => q.id !== runId);
    if (next.length === this.parallelQueue.length) return;
    this.parallelQueue = next;
    this.postParallelQueue();
  }

  /**
   * Register a started daemon-held run on its session timeline and flush buffered events.
   *
   * `status` is the daemon status that triggered the materialization: the row is committed with
   * it, because a status-less `runCreated` defaults to `created` and every live-run surface
   * (task hub「运行中」, composer status) only counts `executing` / `awaiting`.
   */
  private materializeQueuedRun(runId: string, status: RunStatus = "executing"): void {
    const idx = this.parallelQueue.findIndex((q) => q.id === runId);
    if (idx === -1) return;
    const item = this.parallelQueue[idx];
    // 只有 daemon-held 条目会被物化；intent 没有 run，也不会走到这里。
    if (!item || item.kind !== "held") return;
    this.parallelQueue.splice(idx, 1);
    this.postParallelQueue();
    const entry = item.sessionRootRunId ? this.timeline.get(item.sessionRootRunId) : null;
    const root = item.workspaceRoot || this.workspaceRoot;
    if (!root) {
      this.log.warn(`queued run ${runId}: no workspace root; dropping queue entry`);
      return;
    }
    const sessionKey =
      entry?.sessionRootRunId ??
      this.timeline.sessionRootForRun(runId) ??
      item.sessionRootRunId ??
      null;
    try {
      this.timeline.commitCreatedRun(runId, root, { type: "runCreated", run: item.meta, status });
    } catch (e) {
      this.log.warn(`queued run ${runId}: commitCreatedRun failed: ${describeError(e)}`);
    }
    // attachRun when the run belongs to a non-focused session skeleton.
    if (sessionKey && !this.sessionHasRun(sessionKey, runId)) {
      this.timeline.attachRun(runId, sessionKey);
    }
    this.flushOrphanRunEvents(runId);
    const convKey = sessionKey ?? this.activeSessionRootRunId;
    const convEntry = convKey ? this.timeline.get(convKey) : null;
    const conv = normalizeConversationState(convEntry?.conversation ?? this.conversation);
    if (conv.runs.some((r) => r.runId === runId)) {
      this.post({ type: "runCreated", run: item.meta, status });
    }
    this.log.info(`daemon-held run started: ${runId} (${this.parallelQueue.length} still queued)`);
  }

  /**
   * 放行一条「发送意图」：这一刻才真正 CreateRun。忙时带 `reject_when_no_slot`，
   * 成功 = 出队（时间线行由这次 send 内部 commitCreatedRun 追加，与出队是同一拍）；
   * 失败（无名额）= 条目留在队首，等运行中任务结束由 drain 再试。
   */
  private async releaseQueuedIntent(item: QueuedParallelItem): Promise<void> {
    const started = await this.send(
      item.text,
      item.mode,
      item.modelId,
      { ...item.options, parallel: true },
      item.sessionRootRunId,
      false,
      item.sandboxScope,
    );
    if (!started) {
      this.notice("info", "当前没有空闲名额，排队任务会在名额释放后自动开始");
      return;
    }
    this.parallelQueue = this.parallelQueue.filter((q) => q.id !== item.id);
    this.postParallelQueue();
    this.log.info(`parallel queue: released intent ${item.id}`);
  }

  /** Manual override (panel「立即开始」): release the queued item now. */
  private startQueuedParallel(id: string): void {
    const item = this.parallelQueue.find((q) => q.id === id);
    if (!item) return;
    if (item.kind === "intent") {
      // 意图还没有 run：放行 = 现在做一次 CreateRun（见 releaseQueuedIntent）。
      void this.releaseQueuedIntent(item);
      return;
    }
    void this.daemon
      .ensureClient()
      .then((client) => client.startRun(id))
      .then(() => {
        this.log.info(`parallel queue: manual start for ${id}`);
        // The Executing status event materializes the row via onRunEvent.
        // 事件丢一帧就会留下永远「排队中」的假行：稍后按 daemon 真实状态对账一次。
        setTimeout(() => this.reconcileParallelQueue(), QUEUE_RECONCILE_AFTER_START_MS);
      })
      .catch((e) => {
        const { code, detail } = explainError(e);
        const text = describeError(e);
        this.log.warn(`parallel queue: start failed for ${id}: ${text}`);
        // daemon 的 FIFO 闸门会在名额释放时自动放行排队 Run，「立即开始」只是抢跑：
        // 全局名额已满是预期结果，不该弹报错；已经出队/开跑时把本地队列行同步掉即可。
        if (code === "FAILED_PRECONDITION" && /concurrency limit reached/i.test(detail)) {
          this.notice("info", "当前没有空闲名额，排队任务会在名额释放后自动开始");
          return;
        }
        if (code === "NOT_FOUND") {
          // Run 已不在 daemon 队列里 —— 多半是被 daemon 自己放行开跑了。直接清本地行会
          // 丢掉「已开跑但 Executing 事件还没到」的那一行（事件到达时 isQueuedRun 已是
          // false，只会被当成 orphan 缓冲，时间线永远不会出现），所以交给对账按真实状态收敛。
          this.reconcileParallelQueue();
          return;
        }
        this.notice("error", `排队任务启动失败：${text}`);
      });
  }

  private removeQueuedParallel(id: string): void {
    const item = this.parallelQueue.find((q) => q.id === id);
    if (!item) return;
    if (item.kind === "intent") {
      // 纯本地：意图从未产生 run，取消它只是丢掉这条待发意图。走 RemoveRun 会在 daemon 落一条
      // CANCELLED 终态，时间线上跟着长出一行 —— 正是要消掉的现象。
      this.parallelQueue = this.parallelQueue.filter((q) => q.id !== id);
      this.postParallelQueue();
      this.log.info(`parallel queue: removed intent ${id}`);
      return;
    }
    void this.daemon
      .ensureClient()
      .then((client) => client.removeRun(id))
      .then(() => {
        this.parallelQueue = this.parallelQueue.filter((q) => q.id !== id);
        this.postParallelQueue();
        this.log.info(`parallel queue: removed ${id}`);
      })
      .catch((e) => {
        // Not queued anymore (already started by the daemon drain): drop the row.
        const text = describeError(e);
        if (/not queued|NOT_FOUND|not found/i.test(text)) {
          this.parallelQueue = this.parallelQueue.filter((q) => q.id !== id);
          this.postParallelQueue();
          return;
        }
        this.log.warn(`parallel queue: remove failed for ${id}: ${text}`);
      });
  }

  /**
   * 排队行编辑：只有尚未开跑的 daemon-held Run 能改（它的提示词还没进上下文）。
   * daemon 侧原地改队列项与落库记录，队列位置不变；本地同步行文案与 `meta`，
   * 这样放行后这一轮在时间线上显示的就是改过的提示词。
   */
  private updateQueuedParallel(id: string, prompt: string): void {
    const item = this.parallelQueue.find((q) => q.id === id);
    if (!item) return;
    const next = prompt.trim();
    if (!next || next === item.text) return;
    if (item.kind === "intent") {
      // 纯本地：意图还没有 run 记录，改的就是这条待发意图本身，放行后再建 run。
      item.text = next;
      this.postParallelQueue();
      this.log.info(`parallel queue: prompt updated for intent ${id}`);
      return;
    }
    void this.daemon
      .ensureClient()
      .then((client) => client.updateQueuedRun(id, next))
      .then((applied) => {
        const queued = this.parallelQueue.find((q) => q.id === id);
        if (!queued || queued.kind !== "held") return;
        queued.text = applied;
        queued.meta = { ...queued.meta, prompt: applied };
        this.postParallelQueue();
        this.log.info(`parallel queue: prompt updated for ${id}`);
      })
      .catch((e) => {
        const text = describeError(e);
        // 已经开跑（daemon 报 NOT_FOUND）：提示词已进上下文，改不了；行由 onRunEvent 物化。
        if (/not queued|NOT_FOUND|not found/i.test(text)) {
          this.parallelQueue = this.parallelQueue.filter((q) => q.id !== id);
          this.postParallelQueue();
          return;
        }
        this.log.warn(`parallel queue: prompt update failed for ${id}: ${text}`);
        this.notice("error", `排队任务改提示词失败：${text}`);
      });
  }

  private finishRun(runId: string): void {
    const sessionKey = this.timeline.sessionRootForRun(runId);
    const active = sessionKey !== null && sessionKey === this.activeSessionRootRunId;
    const entry = sessionKey !== null ? this.timeline.get(sessionKey) : null;
    const conv = normalizeConversationState(entry?.conversation ?? this.conversation);
    if (!conv.runs.some((r) => r.runId === runId)) {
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
      // A slot freed up — start the next queued parallel task (if any).
      this.drainParallelQueue(sessionKey);
      return;
    }
    if (parallelBatchStillLive(conv, runId)) {
      this.autoAllow.delete(runId);
      this.fireActive(this.isRunActive);
      return;
    }
    setParent(runId, true);
    this.autoAllow.delete(runId);
    this.fireActive(this.isRunActive);
    // 主任务（非并行分支）结束也算「运行中的任务全部结束」：放行排队队首。
    this.drainParallelQueue(sessionKey);
    this.reconcileParallelQueue();
  }

  /** Open mirror streams for every child id visible on the parent turn (spawn output / subagent rows). */
  private syncSubagentMirrors(parentRunId: string, sessionKey: string | null): void {
    if (this.subagentMirrorTransportPaused()) return;
    const { conversation: conv } = this.conversationForRun(parentRunId);
    const run = normalizeConversationState(conv).runs.find((r) => r.runId === parentRunId);
    if (!run) return;
    for (const hint of collectSubagentWatchHints(run)) {
      this.watchSubagent(parentRunId, {
        kind: "subagentStarted",
        seq: 0,
        timestampMs: Date.now(),
        childRunId: hint.childRunId,
        task: hint.task,
        subagentKind: hint.subagentKind,
      }, sessionKey, hint.status);
    }
  }

  private subagentMirrorTransportPaused(): boolean {
    if (this.daemon.connection.status === "disconnected") return true;
    return Date.now() < this.subagentStreamGlobalBackoffUntil;
  }

  private clearSubagentMirrorBackoff(): void {
    this.subagentStreamGlobalBackoffUntil = 0;
    this.subagentStreamBackoffUntil.clear();
    this.subagentStreamWarned.clear();
  }

  private noteSubagentStreamOpenFailure(childRunId: string, err: unknown): void {
    if (isDaemonTransportFailure(err)) {
      const until = Date.now() + SUBAGENT_STREAM_BACKOFF_MS;
      this.subagentStreamGlobalBackoffUntil = Math.max(this.subagentStreamGlobalBackoffUntil, until);
      this.subagentStreamBackoffUntil.set(childRunId, until);
    }
    this.postMirrorHealth(childRunId, true);
    const warnKey = isDaemonTransportFailure(err) ? "channel" : childRunId;
    if (this.subagentStreamWarned.has(warnKey)) return;
    this.subagentStreamWarned.add(warnKey);
    this.log.warn(`sub-agent ${childRunId}: cannot open stream: ${describeError(err)}`);
    setTimeout(() => this.subagentStreamWarned.delete(warnKey), SUBAGENT_STREAM_BACKOFF_MS);
  }

  private resyncSubagentMirrorsForConversation(conversation: ConversationState): void {
    for (const run of normalizeConversationState(conversation).runs) {
      if (isTerminalStatus(run.status)) continue;
      this.syncSubagentMirrors(run.runId, this.timeline.sessionRootForRun(run.runId));
    }
  }

  /**
   * 重同步：把本会话里每一个非终态 run 的子代理镜像流重新建立一遍。
   *
   * 触发点（有限可枚举）：用户点「重试」、渲染器 ready、daemon 重连/重启、周期对账。
   * `watchSubagent` 对已有镜像流且已有内容的情况是幂等的（早退），因此重复调用只会
   * 补上「丢了的那条」，不会惊扰正常的流。
   */
  async resyncMirrorsNow(): Promise<void> {
    if (this.disposed) return;
    try {
      const client = await this.daemon.ensureClient();
      this.clearSubagentMirrorBackoff();
      await this.ensureStreamsForConversation(client, this.conversation);
      this.resyncSubagentMirrorsForConversation(this.conversation);
    } catch (e) {
      this.log.warn(`manual mirror resync failed: ${describeError(e)}`);
    }
  }

  /**
   * 周期对账（对齐 K8s informer 的无条件 relist）：即使连接没断、事件没报错，也定期把
   * 非终态 run 的镜像流对一遍，专门防「静默发散」——连接活着、事件在路上、状态就是不动。
   * 只有存在非终态 run 时才跑，空闲会话零成本。
   */
  private startMirrorReconcileTimer(): void {
    if (this.mirrorReconcileTimer !== null) return;
    this.mirrorReconcileTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.subagentMirrorTransportPaused()) return;
      // 水位对账与镜像重连是两件事，别合并：前者**无条件**跑（终态 run 也可能被渲染器
      // 漏掉，而漏掉终态恰恰就是「僵尸转圈卡」），后者只在有非终态 run 时才需要。
      this.postProjectionCheck();
      const runs = normalizeConversationState(this.conversation).runs;
      if (!runs.some((r) => !isTerminalStatus(r.status))) return;
      void this.resyncMirrorsNow();
    }, MIRROR_RECONCILE_INTERVAL_MS);
    this.mirrorReconcileTimer.unref?.();
  }

  private stopMirrorReconcileTimer(): void {
    if (this.mirrorReconcileTimer === null) return;
    clearInterval(this.mirrorReconcileTimer);
    this.mirrorReconcileTimer = null;
  }

  /**
   * 下发权威水位（对账参考量）。每一跳只对账**相邻上游** —— 渲染器对账主机（这里），
   * 主机对账 daemon（`onRunEvent` 的 seq gap 检测 + 周期 GetRun）。让每一跳都直连真相源
   * 更贵，而且一旦对不上也说不清是哪一跳漏的。
   *
   * 这里发的是**主机投影的 lastSeq**，不是另查 daemon 拿的 max seq：它表示
   * 「主机已持有、且可能已经转发给你的进度」，正是渲染器该比对的量。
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
   * 渲染器请求差额重放：水位对账发现本地投影落后，或检测到序号空洞。
   *
   * 复用 `StreamRun` 自带的「先按 seq 回放、再切 live」语义，所以这里只要从请求水位
   * 重建一条流即可，不需要另写一套补帧协议。`startStream` 会先取消该 run 现有的流；
   * 两边重叠的帧由渲染器的 `(runId, seq)` 幂等吸收（`applyRunEvent` 的 `ev.seq <= lastSeq` 早退）。
   *
   * 边界：只接受本会话里的 run（渲染器可能带着上一个会话的记忆来请求），且只在确实
   * 落后时才动 —— 否则就是对着已同步的投影做无谓的 daemon 往返。
   */
  private async replayRunRequest(runId: string, fromSeq: number): Promise<void> {
    if (this.disposed || this.subagentMirrorTransportPaused()) return;
    const run = normalizeConversationState(this.conversation).runs.find((r) => r.runId === runId);
    if (!run) return;
    const from = Number.isFinite(fromSeq) && fromSeq > 0 ? Math.floor(fromSeq) : 0;
    if (from >= run.lastSeq) return;
    try {
      const client = await this.daemon.ensureClient();
      this.log.info(`run ${runId}: renderer watermark ${from} < ${run.lastSeq}; replaying diff`);
      this.startStream(client, runId, from);
    } catch (e) {
      this.log.warn(`run ${runId}: replay request failed: ${describeError(e)}`);
    }
  }

  /** Tell the renderer whether a child run's live mirror path is currently trustworthy. */
  private postMirrorHealth(childRunId: string, desynced: boolean): void {
    if (this.mirrorHealthPosted.get(childRunId) === desynced) return;
    this.mirrorHealthPosted.set(childRunId, desynced);
    this.post({ type: "subagentMirrorHealth", runId: childRunId, desynced });
  }

  /** True while `childRunId` is known but not yet terminal — i.e. losing its stream matters. */
  private mirrorRunIsLive(parentRunId: string, childRunId: string): boolean {
    const { conversation } = this.conversationForRun(parentRunId);
    const run = normalizeConversationState(conversation).runs.find((r) => r.runId === childRunId);
    return run !== undefined && !isTerminalStatus(run.status);
  }

  /**
   * Mirror a delegated child run into the parent session so delegate rows can
   * show live stream text; still route approvals through the parent session UX.
   */
  private watchSubagent(
    parentRunId: string,
    started: Extract<RunEvent, { kind: "subagentStarted" }>,
    sessionHint: string | null = null,
    /** Status the parent's card already reports for this child; `null` when unknown. */
    childCardStatus: RunStatus | null = null,
  ): void {
    const childRunId = started.childRunId.trim();
    if (!childRunId) return;
    if (this.subagentStreamPending.has(childRunId)) return;
    const childBackoff = this.subagentStreamBackoffUntil.get(childRunId);
    if (childBackoff !== undefined && Date.now() < childBackoff) {
      // 打不开就说打不开：卡片必须能退到中性/失联态，而不是继续转圈假装在跟踪。
      if (this.mirrorRunIsLive(parentRunId, childRunId)) this.postMirrorHealth(childRunId, true);
      return;
    }
    if (this.subagentMirrorTransportPaused()) {
      if (this.mirrorRunIsLive(parentRunId, childRunId)) this.postMirrorHealth(childRunId, true);
      return;
    }

    let sessionKey = sessionHint ?? this.timeline.sessionRootForRun(parentRunId);
    if (sessionKey === null) {
      sessionKey = this.activeSessionRootRunId;
      if (sessionKey !== null) this.timeline.attachRun(parentRunId, sessionKey);
    }
    if (sessionKey === null) {
      this.log.warn(`sub-agent ${childRunId}: no session for parent ${parentRunId}; mirror skipped`);
      return;
    }

    const { conversation: conv } = this.conversationForRun(parentRunId);
    const mirrored = normalizeConversationState(conv).runs.find((r) => r.runId === childRunId);
    const existingStream = this.subagentStreams.get(childRunId);
    if (existingStream) {
      const hasTimeline =
        (mirrored?.items.length ?? 0) > 0 || (mirrored !== undefined && isTerminalStatus(mirrored.status));
      if (hasTimeline) {
        this.postMirrorHealth(childRunId, false);
        return;
      }
      existingStream.cancel();
      this.subagentStreams.delete(childRunId);
    }

    const parent = normalizeConversationState(this.conversationForRun(parentRunId).conversation).runs.find(
      (r) => r.runId === parentRunId,
    );
    const task = started.task.trim();
    // 种子状态照实：`syncSubagentMirrors` 会在每次会话打开时为一个历史轮次的子 run 重新播种行，
    // 猜成 `executing` 就等于给一段早已跑完的历史点亮「N 个运行中」（2026-10-08 实测：打开一个
    // 全终态的会话，126 ms 后胶囊数出两轮）。未知就留 `created` 占位：它在 `workingComposerRuns`
    // 里不算「在跑」，而它的镜像流几十毫秒内就会送来真实状态。
    const seedStatus = mirroredChildSeedStatus(childCardStatus);
    // A child of a finished turn is history, not a live watch: seed the mirror row as replay
    // (and with the parent's clock), otherwise the row reads non-terminal with a fresh
    // `createdAtMs` and the bottom「准备中」bar lights up over a conversation that ended
    // long ago — until the child's own stream eventually lands a terminal status.
    const parentFinished = parent != null && isTerminalStatus(parent.status);
    const meta: RunMeta = {
      runId: childRunId,
      prompt: task ? subtaskModalPrompt(task) : "sub-agent",
      parentRunId,
      // 行来自 `subagentStarted`（事件不带 RunKind）：这一行必然是被委派的子 run，
      // 身份必须写进 `RunMeta.subagent`，否则续跑合并会把它当成续跑子 run 吞进主时间线。
      subagent: true,
      mode: parent?.mode ?? null,
      modelId: parent?.modelId ?? null,
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: parentFinished ? parent?.createdAtMs ?? Date.now() : Date.now(),
      replay: isTerminalStatus(seedStatus) || parentFinished,
    };

    if (!this.sessionHasRun(sessionKey, childRunId)) {
      this.timeline.attachRun(childRunId, sessionKey);
      const applied = this.timeline.applyRunAction(childRunId, {
        type: "runCreated",
        run: meta,
        status: seedStatus,
      });
      // 主进程与渲染端必须发同一个状态：两边不一致时，前端拿到的是 `created` 默认值（就是那条
      // 假「运行中」的另一半）。
      if (applied?.focused) this.post({ type: "runCreated", run: meta, status: seedStatus });
      this.flushOrphanRunEvents(childRunId);
    }

    this.subagentStreamPending.add(childRunId);
    void this.daemon
      .ensureClient()
      .then((client) => {
        if (subagentDumpEnabled) dumpSubagentStreamOpen(childRunId, parentRunId, 0);
        const stream = client.streamRun(childRunId, 0, {
          onEvent: (raw) => {
            const ev = normalizeRunEvent(raw);
            if (!ev) return;
            // TEMP probe (see subagent-event-dump.ts): watermark before this event lands.
            const lastSeqBefore = subagentDumpEnabled
              ? runLastSeq(this.conversationForRun(parentRunId).conversation, childRunId)
              : 0;
            if (probeEnabled) {
              // TEMP probe (see subtask-card-probe.ts): sample once this event has landed.
              setTimeout(() => {
                try {
                  const { conversation } = this.conversationForRun(parentRunId);
                  captureSubtaskCardProbe(conversation, parentRunId, childRunId);
                } catch {
                  /* the probe must never break a run */
                }
              }, 0);
            }
            if (ev.kind === "approval") {
              this.rememberApprovalOwner(childRunId, ev.callId);
              void this.onSubagentApproval(parentRunId, childRunId, ev.callId, ev.toolName, ev.argumentsJson, ev.reason);
            }
            if (ev.kind === "planProposed") {
              // 子运行的 Plan 卡也会渲染（弹层/镜像），同样登记真实归属。
              this.rememberApprovalOwner(childRunId, ev.callId);
            }
            if (ev.kind === "questionsProposed") {
              // 提问卡一样能出现在子运行镜像里，照 plan 的做法登记。
              this.rememberApprovalOwner(childRunId, ev.callId);
            }
            let focused = false;
            if (this.sessionHasRun(sessionKey, childRunId)) {
              const applied =
                this.timeline.applyRunAction(childRunId, { type: "runEvent", runId: childRunId, event: ev })?.focused ??
                false;
              focused = applied;
              // 子运行的审批要么在弹层里由用户点（此时 `onSubagentApproval` 直接返回、不自动放行），
              // 要么由父运行的「本次全部允许」自动放行 —— 后者与主路径同理，不能把待审批态推给界面。
              const autoAllowedByParent = !this.overlayActive(childRunId) && this.autoAllow.has(parentRunId);
              if (applied && !(ev.kind === "approval" && autoAllowedByParent)) {
                this.post({ type: "runEvent", runId: childRunId, event: ev });
              }
            }
            if (subagentDumpEnabled) {
              dumpSubagentEvent({
                runId: childRunId,
                parentRunId,
                seq: ev.seq,
                kind: ev.kind,
                text: capturedEventText(ev),
                payloadName: raw.payload ?? "",
                lastSeqBefore,
                focused,
                tsMs: Date.now(),
              });
            }
            // 终态不是流的终点：daemon 在 Completed 之后还会补发 FilesChanged 汇总与 Metrics
            // （见 `stream_run` 的「不在终态关流」），这里提前 cancel 会让镜像丢掉改动清单。
            if (ev.kind === "subagentStarted") {
              this.watchSubagent(childRunId, ev);
            } else if (ev.kind === "subagentFinished") {
              this.subagentStreams.get(ev.childRunId)?.cancel();
              this.subagentStreams.delete(ev.childRunId);
              this.postMirrorHealth(ev.childRunId, false);
            }
          },
          onEnd: () => {
            this.subagentStreams.delete(childRunId);
            // 正常收尾（子代理已终态）不算失联；非终态就断了才要显式告诉界面。
            this.postMirrorHealth(childRunId, this.mirrorRunIsLive(parentRunId, childRunId));
          },
          onError: (err) => {
            this.subagentStreams.delete(childRunId);
            if (isDaemonTransportFailure(err)) {
              this.noteSubagentStreamOpenFailure(childRunId, err);
            } else {
              this.log.warn(`sub-agent ${childRunId}: stream error: ${describeError(err)}`);
            }
            this.postMirrorHealth(childRunId, this.mirrorRunIsLive(parentRunId, childRunId));
          },
        });
        this.subagentStreams.set(childRunId, stream);
        this.subagentStreamBackoffUntil.delete(childRunId);
        this.postMirrorHealth(childRunId, false);
      })
      .catch((e) => this.noteSubagentStreamOpenFailure(childRunId, e))
      .finally(() => {
        this.subagentStreamPending.delete(childRunId);
      });
  }

  /** Sub-agent approvals are decided in a modal dialog: they have no card in the parent timeline. */
  private async onSubagentApproval(parentRunId: string, childRunId: string, callId: string, toolName: string, argumentsJson: string, reason: string): Promise<void> {
    if (this.overlayActive(childRunId)) return;
    const approvalKey = `${childRunId}:${callId}`;
    if (this.subagentApprovalDialogs.has(approvalKey)) return;
    this.subagentApprovalDialogs.add(approvalKey);
    if (this.subagentApprovalDialogs.size > 500) this.subagentApprovalDialogs.clear();
    // 重放消抖：等 reducer 吃完紧随其后的决议事件再决定要不要弹框（见常量处的注释）。
    await new Promise((resolve) => setTimeout(resolve, SUBAGENT_APPROVAL_DIALOG_DELAY_MS));
    if (this.disposed) return;
    if (this.autoAllow.has(parentRunId)) {
      // 已被「本次运行全部允许」覆盖：不弹框直接放行（与 onApprovalRequested 的自动放行同理）。
    } else if (!this.subagentApprovalStillPending(childRunId, callId)) {
      // 历史审批在重放中已被后续 tool_finished 决议 —— 不是真请求，不弹框。
      this.subagentApprovalDialogs.delete(approvalKey);
      return;
    } else {
      const summary = summarizeArgs(toolName, argumentsJson);
      const detail = [`Sub-agent ${childRunId.slice(0, 8)}: ${toolShortName(toolName)} wants to run`, summary, reason ? `Reason: ${reason}` : ""]
        .filter((s) => s !== "")
        .join("\n");
      const choice = await this.host.confirmApproval(detail, "Allow");
      if (choice === "deny") {
        this.subagentApprovalDialogs.delete(approvalKey);
        try {
          const client = await this.daemon.ensureClient();
          await client.approveTool(childRunId, callId, false);
          this.log.info(`sub-agent ${childRunId} call ${callId}: denied`);
          this.settleSubagentApproval(childRunId, callId, false);
        } catch (e) {
          this.log.info(`sub-agent ${childRunId} call ${callId}: deny not delivered: ${describeError(e)}`);
        }
        return;
      }
      if (choice === "allowAll") this.autoAllow.add(parentRunId);
    }
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(childRunId, callId, true);
      this.log.info(`sub-agent ${childRunId} call ${callId}: allowed${this.autoAllow.has(parentRunId) ? " (allow-all this run)" : ""}`);
      this.settleSubagentApproval(childRunId, callId, true);
    } catch (e) {
      const desc = describeError(e);
      // 点的是已被超时/重复投递淘汰的旧弹框：run 的待审批早已不在 —— 降级为 info，不弹错误条。
      if (desc.includes("no pending approval")) {
        this.log.info(`sub-agent ${childRunId} call ${callId}: approval already resolved; ignoring stale decision`);
        return;
      }
      this.notice("error", `sub-agent approval failed: ${desc}`);
    }
  }

  /**
   * 把子代理审批决议落回会话状态。原生弹框的决策不经过 `approve()`，若不在此处归约，
   * 主对话/弹层里的审批卡会永远停在 awaiting approval —— 用户再点就是 stale，看起来像"按钮失效"。
   */
  private settleSubagentApproval(childRunId: string, callId: string, approved: boolean): void {
    const decision: "allowed" | "denied" = approved ? "allowed" : "denied";
    // 弹框等待期间用户可能已点进弹层：两条状态树都要落定。
    if (this.overlayActive(childRunId)) {
      this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
        type: "approvalDecided",
        runId: childRunId,
        callId,
        decision,
        source: "panel",
      });
      this.postSubagentDetail();
    }
    this.dispatch({ type: "approvalDecided", runId: childRunId, callId, decision, source: "panel" });
    this.post({ type: "approvalDecided", runId: childRunId, callId, decision, source: "panel" });
  }

  /** True when the mirrored run still shows this call's approval as undecided. */
  private subagentApprovalStillPending(childRunId: string, callId: string): boolean {
    try {
      const { conversation: conv } = this.conversationForRun(childRunId);
      const run = normalizeConversationState(conv).runs.find((r) => r.runId === childRunId);
      if (!run) return true;
      return run.items.some((item) => {
        if (item.kind === "tool") return item.callId === callId && item.approval?.decision === "pending";
        if (item.kind === "approval") return item.approval.callId === callId && item.approval.decision === "pending";
        return false;
      });
    } catch {
      return true; // 状态查不到时宁可弹框（fail-open），不能把真审批吞掉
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
    const ok = await this.daemon.recoverConnection();
    this.post({ type: "connection", connection: this.daemon.connection });
    if (!ok) {
      this.notice("error", mainT(this.settings.locale, "notice.conn.failed"));
      return;
    }
    this.notice("info", mainT(this.settings.locale, "notice.conn.restored"));
    await this.refreshModelCatalog();
    this.modelId = this.resolveModelId(this.modelId);
    this.post({ type: "config", config: this.panelConfig() });
    this.post({ type: "modelSelected", modelId: this.modelId });
    if (this.settings.resumeRunsAfterReconnect) {
      await this.syncActiveSessionAfterReconnect();
    }
  }

  private async restartDaemon(): Promise<void> {
    try {
      await this.daemon.restart();
      this.post({ type: "connection", connection: this.daemon.connection });
      await this.refreshModelCatalog();
      this.modelId = this.resolveModelId(this.modelId);
      this.post({ type: "config", config: this.panelConfig() });
      this.post({ type: "modelSelected", modelId: this.modelId });
      this.notice("info", `daemon ${this.daemon.connection.version ?? ""} is running`);
      if (this.settings.resumeRunsAfterReconnect) {
        await this.syncActiveSessionAfterReconnect();
      }
    } catch (e) {
      this.notice("error", describeError(e));
    }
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
    if (!this.settings.resumeRunsAfterReconnect) return;
    const conversation = this.conversation;
    if (normalizeConversationState(conversation).runs.length === 0) return;
    try {
      const client = await this.daemon.ensureClient();
      this.clearSubagentMirrorBackoff();
      await this.ensureStreamsForConversation(client, conversation);
      this.resyncSubagentMirrorsForConversation(conversation);
    } catch (e) {
      this.log.warn(`post-reconnect run sync failed: ${describeError(e)}`);
    }
  }

  // ---------------------------------------------------------------------
  // Model selection
  // ---------------------------------------------------------------------

  private modelSelection(candidate: string | null): { id: string; match: ModelSelectionMatch } {
    const { options, defaultId } = this.pickerModel();
    return resolveModelSelection(options, candidate, defaultId);
  }

  private resolveModelId(candidate: string | null): string {
    return this.modelSelection(candidate).id;
  }

  private selectedModel(): ModelOption {
    const { options } = this.pickerModel();
    return findModelOption(options, this.modelId) ?? findModelOption(options, DAEMON_DEFAULT_MODEL_ID)!;
  }

  /**
   * Guarantee the run never carries a profile name the daemon cannot resolve.
   *
   * The composer offers `profile:<name>` options from three sources: Desktop user models,
   * the live daemon catalog, and the shipped built-in table. Only Desktop user models are
   * mirrored into `config.toml`, so a shipped built-in the daemon never loaded — or a name
   * left over from an older id scheme — is rejected by `CreateRun` as "unknown model
   * profile". Desktop owns that file, so drift is repaired here by re-syncing the managed
   * profile block, hot-reloading, and re-reading the catalog.
   *
   * Unlike a best-effort repair, a name that is *still* unknown must not be sent: the run
   * falls back to `auto` routing and the user is told which model was substituted. The
   * remembered per-session selection is intentionally left alone — a transient daemon
   * outage should not silently rewrite the user's pick.
   */
  /**
   * 发送前门控：与 `ensureSelectedProfileLoaded` 共用 `probeProfile`，保证「自愈机会」
   * （repair + refresh 复验）对一次发送只发生一次。
   *
   * 目录未知（daemon 未连接 / 目录没拉到）时**不阻断**：误阻断比静默降级更糟，交给
   * `ensureSelectedProfileLoaded` 这道最后防线。
   */
  async checkSendModel(modelId: string): Promise<SendModelVerdict> {
    // 本地目录里找不到的 id 也要 probe 一次：`profile:` 名可能只是目录尚未拉到，
    // probe 内的 repair + refresh 是它变可解析的唯一机会。
    const selected = findModelOption(this.pickerModel().options, modelId) ?? {
      id: modelId,
      label: modelId,
      provider: "",
      modelId: "",
      baseUrl: "",
    };
    const { missing, catalogKnown } = await this.probeProfile(selected);
    const blocked = catalogKnown && missing !== null;
    return {
      catalogKnown,
      resolvable: !blocked,
      missing: blocked ? missing : null,
      // 候选一律来自主进程目录（`ModelOption.id`），渲染器不做任何归一化、不拼裸字符串。
      candidates: blocked
        ? resolvableModelOptions(
            this.pickerModel().options,
            this.catalogProfileNames(),
          )
        : [],
    };
  }

  /** 本次 run 实际使用的模型：持久选择走 `this.modelId`，一次性选择只解析传入的 id。 */
  private async resolveSendModel(modelId: string, modelOnce: boolean): Promise<ModelOption> {
    if (!modelOnce) {
      return this.ensureSelectedProfileLoaded(enrichModelOption(this.selectedModel(), this.settings.model));
    }
    const { options } = this.pickerModel();
    const picked = findModelOption(options, modelId);
    if (picked !== null) {
      return this.ensureSelectedProfileLoaded(enrichModelOption(picked, this.settings.model));
    }
    // 弹框给出的 id 在本地解析不出（例如门控通过后目录被改写）：绝不直接发，
    // 退回与最后防线同一层的 auto。
    const auto = findModelOption(options, AUTO_MODEL_ID) ?? findModelOption(options, DAEMON_DEFAULT_MODEL_ID);
    this.log.warn(`one-shot model "${modelId}" is no longer resolvable; falling back to auto routing`);
    this.notice("error", "the model chosen for this message is no longer available; this run uses auto routing");
    return auto ?? enrichModelOption(this.selectedModel(), this.settings.model);
  }

  /**
   * 归一化查 catalog（含 catalogKnown）+ 可选 repair/refresh 复验。
   *
   * 最后防线与发送前门控共用它，避免一次发送做两轮 repair。
   */
  private async probeProfile(model: ModelOption): Promise<{ missing: string | null; catalogKnown: boolean }> {
    const missing = unresolvableProfileName(model.id, this.catalogProfileNames());
    if (missing === null) return { missing: null, catalogKnown: this.modelCatalog !== null };
    if (!this.settings.repairModelProfiles) return { missing, catalogKnown: this.modelCatalog !== null };
    this.log.warn(`daemon is missing model profile "${missing}"; re-syncing config.toml and reloading`);
    try {
      await this.settings.repairModelProfiles();
      await this.refreshModelCatalog();
    } catch (e) {
      this.log.warn(`model profile repair failed: ${describeError(e)}`);
    }
    return {
      missing: unresolvableProfileName(model.id, this.catalogProfileNames()),
      catalogKnown: this.modelCatalog !== null,
    };
  }

  private async ensureSelectedProfileLoaded(model: ModelOption): Promise<ModelOption> {
    const { missing } = await this.probeProfile(model);
    if (missing === null) return model;
    const auto = findModelOption(
      this.pickerModel().options,
      AUTO_MODEL_ID,
    );
    if (auto === null) return model;
    this.log.warn(`model profile "${missing}" is not registered in the daemon; falling back to auto routing`);
    this.notice(
      "error",
      `model "${missing}" is not configured yet; this run uses auto routing — configure it in Settings → Models to use it directly`,
    );
    return auto;
  }

  /**
   * Composer picker inputs. The bundled AUTO profiles and the shipped catalog rows stay
   * hidden — 2.0.2 exposes `auto` only — while `auto` keeps routing to them server-side.
   */
  private pickerModel(): { options: ModelOption[]; defaultId: string } {
    const merged = mergeModelOptions(this.settings.model, this.modelCatalog, {
      hiddenProfiles: autoHiddenProfileNames(),
      // Composer 也只列用户自己添加的服务商：内置目录那几行不再出现，`auto` 仍指向第一档。
      hideShippedBuiltins: true,
    });
    return { options: this.withVendorLabels(merged.options), defaultId: merged.defaultId };
  }

  /**
   * Composer 要同时显示厂商与模型。`vendorId` 只有 12 个 logo 桶，41 家目录厂商会被压成
   * 「自定义」，所以这里按 profile → preset 回填目录里的产品名。
   */
  private withVendorLabels(options: ModelOption[]): ModelOption[] {
    const byProfile = new Map(
      (this.settings.model.userModels ?? []).map((m) => [
        m.id,
        { presetId: m.presetId, accountLabel: m.accountLabel?.trim() ?? "" },
      ]),
    );
    if (byProfile.size === 0) return options;
    return options.map((o) => {
      const name = o.id.startsWith(PROFILE_MODEL_ID_PREFIX) ? o.id.slice(PROFILE_MODEL_ID_PREFIX.length) : "";
      const hit = byProfile.get(name);
      if (!hit) return o;
      // 用户给账号起了名就用它（同厂商两个账号靠这个区分），否则回退到目录里的厂商名。
      if (hit.accountLabel !== "") return { ...o, vendorLabel: hit.accountLabel };
      const preset = PROVIDER_PRESETS.find((p) => p.id === hit.presetId);
      return preset ? { ...o, vendorLabel: preset.label } : o;
    });
  }

  private catalogProfileNames(): ReadonlySet<string> {
    return new Set((this.modelCatalog?.profiles ?? []).map((p) => p.name));
  }

  private setModel(modelId: string): void {
    const { id: resolved, match } = this.modelSelection(modelId);
    // 历史会话回填的是 daemon 侧 `provider/model_id` 标签，与 picker id 指同一个模型：
    // 静默归一化，不当作「未知模型」；只有真认不出来的非标签 id 才提示并落到 auto。
    if (match === "fallback" && !isDaemonModelLabel(modelId)) {
      this.notice("error", `unknown model '${modelId}'; falling back to '${resolved || "daemon default"}'`);
    }
    if (resolved === this.modelId) {
      // 归一化改写了 id 时回推一次，宿主徽标才不会停在裸标签上。
      if (match === "daemon-label") this.post({ type: "modelSelected", modelId: resolved });
      return;
    }
    this.modelId = resolved;
    this.remember({ modelId: resolved });
    this.post({ type: "modelSelected", modelId: resolved });
    // 模型不进热切换：换模型要换整个路由 / 缓存 / 提示词预算，只能从下一次 CreateRun 生效。
    // 正有 Run 在跑时必须说清楚，否则用户以为改完就生效了。
    if (this.activeRunId && this.isRunActive) {
      this.notice("info", "模型已切换：当前会话仍在用原模型，下一条消息起生效");
    }
  }

  /** 未显式选择时的思考档位：低（1024），与 ComposerPicker 的 DEFAULT_EFFORT_BUDGET 对齐。 */
  private static readonly DEFAULT_MODEL_EFFORT_BUDGET = 1024;

  /**
   * 请求级思考档位（会话层，按 composer 模型 id 记忆）。
   * 未选择时对支持推理的模型发 DEFAULT_MODEL_EFFORT_BUDGET（「低」）——不跟随服务商默认。
   * daemon proto 已支持 `ModelSpec.reasoning_budget_tokens`；跨重启持久化待接 settings。
   */
  private readonly modelEfforts = new Map<string, number>();
  /** 请求级上下文窗口覆盖（按 composer 模型 id；0/缺省 = 跟随 profile 配置）。 */
  private readonly modelContexts = new Map<string, number>();
  /** 全局思考档位（budget tokens）：未被单独设置的模型继承它；null = 未显式选择。 */
  private globalEffort: number | null = null;

  private setModelEffort(modelId: string, budget: number): void {
    const safe = Number.isFinite(budget) && budget > 0 ? Math.round(budget) : 0;
    if (safe === 0) this.modelEfforts.delete(modelId);
    else this.modelEfforts.set(modelId, safe);
    this.rememberEfforts();
  }

  private setModelContext(modelId: string, tokens: number): void {
    const safe = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
    if (safe === 0) this.modelContexts.delete(modelId);
    else this.modelContexts.set(modelId, safe);
  }

  /** 全局思考档位：0/非法值 = 清除（回到默认极速），由 CreateRun 兜底。 */
  private setGlobalEffort(budget: number): void {
    this.globalEffort = Number.isFinite(budget) && budget > 0 ? Math.round(budget) : null;
    this.rememberEfforts();
  }

  /** 切工作区时整份换掉档位：档位跟工作区走，不跨工作区串。 */
  private restoreEfforts(remembered: WorkspaceSession | null): void {
    this.globalEffort = remembered?.globalEffort ?? null;
    this.modelEfforts.clear();
    for (const [id, budget] of Object.entries(remembered?.modelEfforts ?? {})) {
      if (Number.isFinite(budget) && budget > 0) this.modelEfforts.set(id, Math.round(budget));
    }
  }

  /** 档位写回当前工作区记忆：同工作区各会话共享，跨工作区互不影响。 */
  private rememberEfforts(): void {
    this.remember({
      globalEffort: this.globalEffort,
      modelEfforts: Object.fromEntries(this.modelEfforts),
    });
  }

  // ---------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------

  /**
   * 「本次运行全部允许」之后，把待审批事件挡在渲染层之外。
   *
   * 审批事件到达主进程时，自动放行还要走一次 daemon 往返（`onApprovalRequested` → ApproveTool
   * → 决策事件）。这段时间里渲染层会先按 `approval.decision === "pending"` 把审批折叠框展开，
   * 决策一到又收回 —— 用户看到的就是「闪一下」。既然这个待审批态注定被自动应答，就不该出现在
   * 界面上：行由 `toolStarted` 建立并一直保持 running。
   *
   * 注意**只挡投递、不挡本地归约**：`onApprovalRequested` 依赖本进程会话镜像里的 pending 项来
   * 触发自动放行（`pendingApprovals`），丢掉它会让 run 永久卡在等待。决策事件照旧下发，
   * 渲染层没有对应待审批项时 `applyApprovalDecision` 是空操作。
   */
  private hidesAutoAllowedApproval(autoAllowKey: string, ev: RunEvent): boolean {
    return ev.kind === "approval" && this.autoAllow.has(autoAllowKey);
  }

  /** 记录审批归属；超量整体清空（审批频率低，全量重建无成本，避免无界增长）。 */
  private rememberApprovalOwner(runId: string, callId: string): void {
    if (this.approvalOwners.size > 400) this.approvalOwners.clear();
    this.approvalOwners.set(callId, runId);
  }

  /** 界面传来的 runId 可能是会话根（审批卡渲染在根时间线）；投递目标以真实归属为准。 */
  private resolveApprovalOwner(runId: string, callId: string): string {
    const owner = this.approvalOwners.get(callId);
    return owner && owner !== runId ? owner : runId;
  }

  private async onApprovalRequested(runId: string, callId: string): Promise<void> {
    const pending = pendingApprovals(this.conversation).find((p) => p.runId === runId && p.approval.callId === callId);
    if (!pending) return;
    if (this.autoAllow.has(runId)) {
      await this.approve(runId, callId, "allow", "autoAllow");
      return;
    }
    this.notifyApproval(runId, pending.approval);
  }

  private notifyApproval(runId: string, approval: ApprovalInfo): void {
    if (this.host.notifyApproval) {
      this.host.notifyApproval({
        kind: "approval",
        runId,
        callId: approval.callId,
        toolName: approval.toolName,
        argumentsJson: approval.argumentsJson,
        reason: approval.reason,
        source: approval.source,
        risk: approval.risk,
        timeoutSecs: approval.timeoutSecs,
        sessionTitle: null,
      });
      return;
    }
    const summary = summarizeArgs(approval.toolName, approval.argumentsJson);
    const title = `${toolShortName(approval.toolName)} requests approval`;
    const body = [summary, approval.reason ? `Reason: ${approval.reason}` : ""].filter((s) => s !== "").join("\n");
    this.host.notify(title, body);
  }

  /** 计划标题：第一个 `# ` 标题，没有就取第一行非空文本。 */
  private planHeadline(markdown: string): string {
    const lines = markdown.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    const heading = lines.find((l) => /^#{1,6}\s+/.test(l));
    const raw = (heading ?? lines[0] ?? "").replace(/^#{1,6}\s+/, "");
    return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
  }

  /** 计划步骤预览：取前 3 条列表项，用 → 串成一行。 */
  private planStepPreview(markdown: string): string | undefined {
    const steps: string[] = [];
    for (const line of markdown.split("\n")) {
      const m = /^\s*(?:\d+[.、)]|[-*+])\s+(.+)$/.exec(line);
      if (!m) continue;
      const text = (m[1] ?? "").replace(/[*`]/g, "").trim();
      if (text !== "") steps.push(text);
      if (steps.length === 3) break;
    }
    return steps.length > 0 ? steps.join(" → ") : undefined;
  }

  /** `PlanProposed` waits for the user; notify when the window is not in front. */
  private notifyPlan(runId: string): void {
    const pending = pendingPlans(this.conversation).find((p) => p.runId === runId);
    if (!pending) return;
    if (this.host.notifyAttention) {
      this.host.notifyAttention({
        kind: "plan",
        runId,
        callId: pending.plan.callId,
        headline: this.planHeadline(pending.plan.planMarkdown),
        detail: this.planStepPreview(pending.plan.planMarkdown),
        sessionTitle: null,
      });
      return;
    }
    this.host.notify("plan proposed", "The agent proposed a plan and is waiting for your decision.");
  }

  /** `QuestionsProposed` 同样只提示：选项在豆包式卡上不内联，回主窗选。 */
  private notifyQuestions(runId: string): void {
    const pending = pendingQuestions(this.conversation).find((p) => p.runId === runId);
    if (!pending) return;
    if (!this.host.notifyAttention) return;
    const { item } = pending;
    const steps = item.steps ?? [];
    const first = steps[0];
    this.host.notifyAttention({
      kind: "questions",
      runId,
      callId: item.callId,
      headline: (first?.prompt || item.prompt || "").trim(),
      optionCount: (first?.options ?? item.options).length,
      multiSelect: first?.multiSelect ?? item.multiSelect ?? false,
      stepIndex: 1,
      stepCount: steps.length > 0 ? steps.length : 1,
      sessionTitle: null,
    });
  }

  /** `ModeSwitchRequested`：只问「切不切」，理由作灰字。 */
  private notifyModeSwitch(runId: string): void {
    const pending = pendingModeSwitches(this.conversation).find((p) => p.runId === runId);
    if (!pending || !this.host.notifyAttention) return;
    this.host.notifyAttention({
      kind: "modeSwitch",
      runId,
      callId: pending.item.callId,
      headline: pending.item.targetMode,
      detail: pending.item.reason.trim() || undefined,
      sessionTitle: null,
    });
  }

  /** Answer a `PlanProposed`: approve as proposed, approve edited text, or reject (the run ends CANCELLED). */
  async decideModeSwitch(runId: string, callId: string, choice: ModeSwitchChoice): Promise<void> {
    const approved = choice === "approve";
    const target = this.resolveApprovalOwner(runId, callId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(target, callId, approved);
    } catch (e) {
      const desc = describeError(e);
      if (desc.includes("no pending approval")) {
        this.log.info(`run ${runId}: mode switch already resolved; ignoring stale ApproveTool`);
        return;
      }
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
    // 提问卡同样可能渲染在续跑链合并视图里（`mergeContinueChainRun` 会把整条链的 runId
    // 重写成锚点 run），所以投递和回填都要认 `approvalOwners` 里的真实归属。
    const target = this.resolveApprovalOwner(runId, callId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(target, callId, true, "", "", skipped ? "" : answer.trim(), skipped);
    } catch (e) {
      const desc = describeError(e);
      // 点的是 run 已结束/被取消后残留的旧卡片：宿主的待审批早已不在 —— 降级为 info，不弹错误条。
      if (desc.includes("no pending approval")) {
        this.log.info(`run ${runId}: questions already resolved; ignoring stale ApproveTool`);
        this.approvalOwners.delete(callId);
        return;
      }
      this.log.error(`ApproveTool(questions ${target}) failed: ${desc}`);
      this.notice("error", `questions decision failed: ${desc}`);
      return;
    }
    this.approvalOwners.delete(callId);
    const decision = skipped ? "skipped" : "answered";
    // 归属被纠正时，决议要落到真实归属 run 的条目上（reducer 按 runId+callId 匹配），
    // 否则合并视图那张卡会一直停在 pending：宿主早就继续跑了，界面还是「等回答」。
    const decidedRunId = target !== runId ? target : runId;
    if (target !== runId) {
      this.log.info(`questions ${callId}: rerouted ${runId.slice(0, 8)} -> ${target.slice(0, 8)}`);
    }
    this.dispatch({
      type: "questionsDecided",
      runId: decidedRunId,
      callId,
      decision,
      answer: skipped ? null : answer.trim(),
    });
    this.post({
      type: "questionsDecided",
      runId: decidedRunId,
      callId,
      decision,
      answer: skipped ? null : answer.trim(),
    });
    this.log.info(`run ${decidedRunId}: questions ${decision}`);
  }

  async approvePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): Promise<void> {
    const approved = choice !== "reject";
    const text = choice === "edit" ? editedPlan.trim() : "";
    if (choice === "edit" && text === "") {
      this.notice("error", "the edited plan is empty; reject it instead");
      return;
    }
    // Plan 卡可能渲染在续跑链合并视图里（run-continue.ts `mergeContinueChainRun` 会把整条链的
    // runId 重写成锚点 run）。暂停→继续后锚点 run 已 Cancelled，而 plan 审批真实挂在续跑 run 上
    // —— 直接用界面传来的 runId 投递必报 "no pending approval (run status Cancelled)"。
    const target = this.resolveApprovalOwner(runId, callId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(target, callId, approved, text);
    } catch (e) {
      const desc = describeError(e);
      // 点的是 run 已被暂停/取消后残留的旧 Plan 卡：宿主的待审批早已不在 —— 降级为 info，不弹错误条。
      if (desc.includes("no pending approval")) {
        // 正常路径：计划即终点，宿主的 plan Run 早已 Completed，本来就没有票可解。
        // 只有「计划已交付（Run Completed）」才转成 Build；Cancelled/Failed 的旧卡仍是陈旧决议。
        const planRun = normalizeConversationState(this.conversation).runs.find((r) => r.runId === target);
        if (this.findPlanItem(target, callId) !== null && planRun?.status === "completed") {
          this.approvalOwners.delete(callId);
          await this.buildFromPlan(runId, target, callId, choice, editedPlan);
          return;
        }
        this.log.info(`run ${runId}: plan decision arrived after the approval was gone; ignoring stale decision`);
        this.approvalOwners.delete(callId);
        return;
      }
      this.log.error(`ApproveTool(plan ${target}, ${choice}) failed: ${desc}`);
      this.notice("error", `plan decision failed: ${desc}`);
      return;
    }
    this.approvalOwners.delete(callId);
    const decision: Exclude<PlanDecision, "pending"> = choice === "reject" ? "rejected" : choice === "edit" ? "edited" : "approved";
    this.markPlanDecided(runId, target, callId, decision);
    this.log.info(`run ${runId}: plan ${decision}`);
  }

  /** 计划决议落到真实归属 run 的条目上（reducer 按 runId+callId 匹配）。 */
  private markPlanDecided(
    runId: string,
    target: string,
    callId: string,
    decision: Exclude<PlanDecision, "pending">,
  ): void {
    if (target !== runId) {
      this.log.info(`plan ${callId}: rerouted ${runId.slice(0, 8)} -> ${target.slice(0, 8)}`);
      this.dispatch({ type: "planDecided", runId: target, callId, decision });
      this.post({ type: "planDecided", runId: target, callId, decision });
    }
    if (this.overlayActive(runId)) {
      this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
        type: "planDecided",
        runId,
        callId,
        decision,
      });
      this.postSubagentDetail();
    } else if (target === runId) {
      this.dispatch({ type: "planDecided", runId, callId, decision });
      this.post({ type: "planDecided", runId, callId, decision });
    }
  }

  /** 该 run 的 plan 卡（含正文与落盘路径）；时间线上的计划条目按 callId 唯一。 */
  private findPlanItem(runId: string, callId: string): Extract<RunItem, { kind: "plan" }> | null {
    const conv = normalizeConversationState(this.conversation);
    for (const run of conv.runs) {
      if (run.runId !== runId) continue;
      for (const item of run.items) {
        if (item.kind === "plan" && item.callId === callId) return item;
      }
    }
    return null;
  }

  /**
   * 计划即终点（Plan run 在交付计划时就已 Completed）：没有待审批可解。
   * 这里的「批准 / 编辑」不是解票，而是 Build —— 拿计划正文另起一个执行 Run；
   * 「拒绝」只落决议，不起 Run。
   */
  private async buildFromPlan(
    runId: string,
    target: string,
    callId: string,
    choice: PlanChoice,
    editedPlan: string,
  ): Promise<void> {
    if (choice === "reject") {
      this.markPlanDecided(runId, target, callId, "rejected");
      await this.recordPlanFileStatus(target, callId, "rejected");
      this.log.info(`run ${runId}: plan rejected (no run started)`);
      return;
    }
    const edited = choice === "edit";
    // 计划 md 是唯一真相源：优先用编辑后的正文（写回文件），否则读落盘文件；
    // 文件缺失才回退到会话内存里的正文。
    const item = this.findPlanItem(target, callId);
    const planPath = item?.planPath ?? "";
    let planText = "";
    if (edited) {
      planText = editedPlan.trim();
      if (planPath !== "") await this.writePlanFile(target, callId, planPath, planText);
    } else {
      planText = (planPath !== "" && this.workspaceRoot ? await readPlanMarkdown(this.workspaceRoot, planPath) : "").trim()
        || (item?.planMarkdown ?? "").trim();
    }
    if (planText === "") {
      this.notice("error", "the plan text is empty; cannot start the build run");
      return;
    }
    // Build 执行 Run 的档位由 composer 当前档位决定；plan 不再叠加一层隐藏回退
    // （modeBeforePlan / defaultMode），也不允许再建一个 plan Run。
    const mode: UiMode = this.mode === "plan" ? "auto" : this.mode;
    const started = await this.send(planBuildPrompt(planText, edited), mode, this.modelId, {
      attachActiveFile: false,
      attachSelection: false,
    });
    if (!started) return;
    this.markPlanDecided(runId, target, callId, edited ? "edited" : "approved");
    await this.recordPlanFileStatus(target, callId, "approved");
    this.log.info(`run ${runId}: plan approved; build run started in mode ${mode}`);
  }

  /**
   * 计划留档落终态。
   *
   * 首选宿主的 `RecordPlanDecision`（daemon 才有写盘权，也会校验路径）；
   * 旧 daemon 没有该 RPC → 返回 `{updated:false}`，退回主进程 best-effort 改 front-matter。
   * 两条路径都失败只记日志，不影响 Build / 拒绝。
   */
  /** 编辑后的计划正文写回 md（唯一真相源）；失败只影响留档。 */
  private async writePlanFile(runId: string, callId: string, planPath: string, body: string): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) return;
    try {
      await writePlanMarkdown(root, planPath, "approved", body);
    } catch (e) {
      this.log.warn(`plan ${callId}: could not write edited plan back to ${planPath}: ${describeError(e)}`);
    }
  }

  private async recordPlanFileStatus(
    runId: string,
    callId: string,
    status: "approved" | "rejected",
  ): Promise<void> {
    const planPath = this.findPlanItem(runId, callId)?.planPath ?? "";
    const root = this.workspaceRoot;
    if (planPath === "" || !root) return;
    try {
      const client = await this.daemon.ensureClient();
      const res = await client.recordPlanDecision(runId, planPath, status === "approved");
      if (res.updated) return;
    } catch (e) {
      this.log.info(`plan ${callId}: RecordPlanDecision unavailable (${describeError(e)}); falling back to local write`);
    }
    try {
      await markPlanFileStatus(root, planPath, status);
    } catch (e) {
      this.log.warn(`plan ${callId}: could not mark ${planPath} as ${status}: ${describeError(e)}`);
    }
  }

  async approve(runId: string, callId: string, choice: ApprovalChoice, source: DecisionSource): Promise<void> {
    const approved = choice !== "deny";
    if (choice === "allowAll") this.autoAllow.add(runId);
    const target = this.resolveApprovalOwner(runId, callId);
    try {
      const client = await this.daemon.ensureClient();
      await client.approveTool(target, callId, approved);
    } catch (e) {
      const text = describeError(e);
      // 旧弹框/旧卡片点在已被超时或重复投递淘汰的审批上：降级为 info，不刷错误条。
      if (text.includes("no pending approval")) {
        this.log.info(`run ${runId} call ${callId}: approval already resolved; ignoring stale decision`);
        this.approvalOwners.delete(callId);
        return;
      }
      this.log.error(`ApproveTool(${target}, ${callId}, ${approved}) failed: ${text}`);
      this.notice("error", `approval failed: ${text}`);
      return;
    }
    this.approvalOwners.delete(callId);
    if (target !== runId) {
      this.log.info(`approval ${callId}: rerouted ${runId.slice(0, 8)} -> ${target.slice(0, 8)} (${source})`);
      // 真实归属 run 的镜像 pending 也要落定，否则子代理弹层/镜像里那张卡会一直挂着。
      if (this.overlayActive(target)) {
        this.subagentOverlay!.conversation = reduceConversation(this.subagentOverlay!.conversation, {
          type: "approvalDecided",
          runId: target,
          callId,
          decision: approved ? "allowed" : "denied",
          source,
        });
      } else {
        this.dispatch({ type: "approvalDecided", runId: target, callId, decision: approved ? "allowed" : "denied", source });
        this.post({ type: "approvalDecided", runId: target, callId, decision: approved ? "allowed" : "denied", source });
      }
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
    if (this.workspaceRoot && isWorkbenchPath(this.workspaceRoot)) {
      this.applyWorkbenchDraftComposerDefaults();
    }
    if (!this.workspaceRoot) this.fireActive(false);
  }

  /**
   * Workbench 草稿页默认 code 面（可读写文件、可跑命令）。
   *
   * 已记住的选择优先：用户在默认工作区手动选了「聊天」面，新建会话不该把它抢回 code。
   */
  private applyWorkbenchDraftComposerDefaults(): void {
    const remembered = this.workspaceRoot ? this.memory.session(this.workspaceRoot) : null;
    this.mode = remembered?.mode ?? "auto";
    this.toolSurface = remembered?.toolSurface ?? "code";
    this.remember({ mode: this.mode, toolSurface: this.toolSurface });
    this.post({ type: "modeChanged", mode: this.mode });
    this.post({ type: "toolSurfaceChanged", toolSurface: this.toolSurface });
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

  /**
   * 从这一轮分叉：把整条会话复制成一条新会话（历史原样带过去），原会话一个字节不动。
   * 侧栏立刻多出一条会话，点开就是完整历史，两条此后各聊各的。
   *
   * `worktree` 为真时先 `git worktree add` 出一个独立 checkout，复制出的会话落在新目录；
   * 工作树开不出来时退回当前工作空间照样复制——用户要的是「开个分支」，不该被仓库状态卡住。
   */
  async forkRun(runId: string, opts: { worktree?: boolean } = {}): Promise<void> {
    const current = this.workspaceRoot;
    if (!current) return;
    let target: { root: string; name: string } | null = null;
    if (opts.worktree === true) {
      const created = await createSessionWorktree({
        repoRoot: current,
        userDataDir: app.getPath("userData"),
      });
      if (created.ok) {
        target = {
          root: created.record.path,
          name: `${this.workspaceName}${mainT(this.settings.locale, "fork.worktreeSuffix")}`,
        };
      } else {
        this.notice("error", mainT(this.settings.locale, "notice.fork.worktreeFailed", { reason: created.reason }));
      }
    }
    try {
      const client = await this.daemon.ensureClient();
      const copied = await client.forkSession(runId, target?.root ?? "");
      if (!copied) throw new Error("fork_session returned no run id");
      await this.openRunFromSidebar(copied, target?.root ?? current, target?.name ?? this.workspaceName);
      // 映射要在工作区切过去之后再记，否则会把新会话绑到原目录。
      if (target) this.bindForkWorktree(copied);
      this.notice(
        "info",
        target
          ? mainT(this.settings.locale, "notice.fork.worktreeReady", { path: target.root })
          : mainT(this.settings.locale, "notice.fork.ready"),
      );
    } catch (e) {
      this.notice("error", mainT(this.settings.locale, "notice.fork.failed", { detail: describeError(e) }));
    }
  }

  /** 分支会话的第一轮就是在工作树里跑的：记下这层映射，供 `worktree:resolve` 反查。 */
  private bindForkWorktree(runId: string): void {
    const root = this.workspaceRoot;
    if (!root) return;
    void bindSessionWorktree(app.getPath("userData"), root, runId).catch((e: unknown) => {
      this.log.error(`bind worktree failed: ${describeError(e)}`);
    });
  }

  /**
   * Continue Working: budget pause or resubscribe after stream loss.
   * Daemon `GetRun` is authoritative; local `failed` + `streamError` may be client-only.
   */
  async resumeRun(runId: string, followUpText?: string, mediaPaths?: readonly string[]): Promise<void> {
    if (!this.workspaceRoot) {
      this.notice("error", "select a workspace first: the agent needs a workspace root");
      return;
    }
    const { conversation: conv } = this.conversationForRun(runId);
    const local = normalizeConversationState(conv).runs.find((r) => r.runId === runId);
    if (!local) {
      this.notice("error", mainT(this.settings.locale, "notice.runResume.missing"));
      return;
    }

    const budgetPaused =
      local.status === "completed" && local.items.some((i) => i.kind === "budgetLimit");
    if (budgetPaused) {
      await this.resumeBudget(runId, followUpText, mediaPaths);
      return;
    }

    if (isUserStoppedRun(local)) {
      await this.resumeBudget(runId, followUpText, mediaPaths);
      return;
    }

    // daemon 重启或网络/上游瞬态故障（断网、超时、断流耗尽、429/5xx）把这一轮判死了：
    // daemon 里它已经是终态，续流不可能，而这一轮又没有结论。像预算暂停那样开一个续跑 turn
    // 接上历史 + todos，否则点「继续」只会弹一句「运行已结束」。
    if (isDaemonRestartedRun(local) || isRecoverableFailedRun(local)) {
      await this.resumeBudget(runId, followUpText, mediaPaths);
      return;
    }

    try {
      const ok = await this.daemon.recoverConnection();
      if (!ok) {
        this.notice("error", mainT(this.settings.locale, "notice.conn.failed"));
        return;
      }
      const client = await this.daemon.ensureClient();
      const summary = await client.getRun(runId);
      if (!summary) {
        this.notice("error", mainT(this.settings.locale, "notice.runResume.notFound"));
        return;
      }
      const dbStatus = runStatusFromProto(summary.status);
      if (isTerminalStatus(dbStatus)) {
        this.notice("error", mainT(this.settings.locale, "notice.runResume.terminal"));
        return;
      }

      const sessionKey = this.timeline.sessionRootForRun(runId);
      if (sessionKey && this.activeSessionRootRunId !== sessionKey) {
        await this.alignSessionForSend(sessionKey);
      }

      this.restoreParentBeforeLiveRun(runId, sessionKey);
      this.streamResumeAttempts.delete(runId);
      this.runStreamsRestarted.delete(runId);
      this.reconnectInFlight.delete(runId);

      this.emitRunPrepareReplay(runId, dbStatus);
      // 点「继续」= 重新拉起这条流：在首条事件回来之前，界面照实说「正在重连」。
      // 必须排在 `emitRunPrepareReplay` 之后 —— 那一步才把行从 failed 复位成非终态。
      this.emitStreamState(runId, "reconnecting", 1, MAX_STREAM_RESUME_ATTEMPTS);
      if (!this.runStreams.has(runId)) {
        this.notice("info", mainT(this.settings.locale, "notice.conn.resumingRun"));
        this.startStream(client, runId, 0);
      }
    } catch (e) {
      this.notice("error", `${mainT(this.settings.locale, "notice.runResume.failed")}: ${describeError(e)}`);
    }
  }

  /** Undo `finishRun` anchoring when the daemon still has this turn live. */
  private restoreParentBeforeLiveRun(runId: string, sessionKey: string | null): void {
    const entry = sessionKey !== null ? this.timeline.get(sessionKey) : null;
    const conv = normalizeConversationState(entry?.conversation ?? this.conversation);
    const idx = conv.runs.findIndex((r) => r.runId === runId);
    const parentRunId = idx > 0 ? (conv.runs[idx - 1]?.runId ?? null) : null;
    if (entry) entry.parentRunId = parentRunId;
    this.remember({ parentRunId });
    if (sessionKey !== null && sessionKey === this.activeSessionRootRunId) {
      this.post({ type: "session", parentRunId });
    }
  }

  private emitRunPrepareReplay(runId: string, status: RunStatus): void {
    const applied = this.timeline.applyRunAction(runId, { type: "runPrepareReplay", runId, status });
    if (!applied || !applied.focused) return;
    this.post({ type: "runPrepareReplay", runId, status });
  }

  /** Resume after tool/turn budget without leaving the current session pane. */
  async resumeBudget(runId: string, followUpText?: string, mediaPaths?: readonly string[]): Promise<void> {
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
    const trimmed = followUpText?.trim() ?? "";
    const prompt = trimmed.length > 0 ? trimmed : SILENT_CONTINUE_PROMPT;
    // 跟进框里贴的图走和主输入框同一条通道（`SendOptions.mediaPaths` → createRun hints.media）：
    // 这里以前传字面量 `{}`，所以即使图已经到了 IPC，也会在这最后一步丢掉。
    const media = (mediaPaths ?? []).filter((p) => p.trim() !== "");
    await this.send(
      prompt,
      this.mode,
      this.modelId,
      {
        attachActiveFile: false,
        attachSelection: false,
        ...(media.length > 0 ? { mediaPaths: media } : {}),
      },
      sessionKey ?? this.activeSessionRootRunId,
      false,
    );
  }

  async sendHistory(): Promise<void> {
    try {
      const client = await this.daemon.ensureClient();
      const root = this.workspaceRoot;
      const runs = await client.listRuns(0, false, true);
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
          // Newest turns stream immediately; older turns replay in the background with
          // bounded concurrency (see startStagedReplay). `streamRunIds` is chain order
          // (oldest first), so the tail slice is the newest turns.
          this.noteActiveSessionForDefer(entry.sessionRootRunId);
          this.startStagedReplay(client, streamRunIds, entry.conversation, entry.sessionRootRunId);
          this.registerHeldQueuedRuns(client, streamRunIds, entry.sessionRootRunId);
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
    const priorOverlay = this.subagentOverlay?.conversation ?? null;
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
      subagent: true,
      mode: modeFromProto(summary.approval_mode),
      modelId: modelIdFromProto(summary.model),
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

  /**
   * (Re)subscribe the overlay event stream. A mid-run transport drop used to end the stream for
   * good: the mirror stream was cancelled when the overlay opened, so nothing advanced the child
   * timeline any more — the modal froze on the last rendered row (e.g. a bare first reasoning
   * token) while the run actually completed. Transient errors now resync from the last applied
   * `lastSeq` with backoff; `already completed` still ends the stream normally.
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
    this.subagentOverlayLivenessTimer.unref?.();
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
      // 上游旁证一：宿主镜像里的同一个子 run。镜像与弹层吃的是同一条子 run 事件流，
      // 镜像还在长而弹层的水位不动，就是弹层这条通道漏了。
      //
      // 两个维度都要比：流式文本是**并进同一个 assistant item** 的，items 数不变时只有 seq 会动。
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

  /** Reduces buffered overlay deltas (merged per same-kind run) and posts the detail once. */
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
    // Terminal frame: force past the post-coalescing window, it can never be the dropped one.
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
   * flush): without that a fast-streaming child run floods the renderer and the modal freezes
   * mid-run — the failure mode `post`'s runEvent batching fixed for the main feed.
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
    // renderer would only skip them as replays; drop them instead of shipping them twice.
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
    const trimmedPreview = preview.trim();
    const hasToolPreview =
      trimmedPreview !== "" && parseUnifiedDiff(trimmedPreview).some((line) => line.kind === "hunk");

    let original = "";
    let modified = "";
    let fileDiffReady = false;

    if (root && target) {
      const current = await this.host.readWorkspaceFile(root, target);
      const proposed = computeProposedContent(toolName, argumentsJson, current);
      if (proposed !== null) {
        original = current ?? "";
        modified = proposed;
        fileDiffReady = current !== proposed;
      } else if (hasToolPreview) {
        // Patch old-text no longer matches disk (CRLF, already applied, file moved):
        // pushing an empty original/modified pair renders the useless "0 differences"
        // dialog. Diff against the run's checkpoint base instead — the same whole-file
        // view the FilesChanged card opens; hunks-only rebuild is the last resort.
        this.log.info(
          `no proposed content for ${target ?? "preview"} via ${toolName} (read ${current === null ? "failed" : "ok"}); trying checkpoint base`,
        );
        if (await this.tryCheckpointDiff(root, target)) return;
      }
    }

    if (hasToolPreview && target && (original !== "" || modified !== "")) {
      this.host.pushDesktop({
        type: "openDiff",
        title,
        path: target,
        original,
        modified,
        unifiedPreview: preview,
      });
      return;
    }

    if (fileDiffReady) {
      this.host.pushDesktop({ type: "openDiff", title: `${title} (proposed)`, path: target!, original, modified });
      return;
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
  private async openRunReview(
    runId: string,
    checkpointId: string,
    paths: string[],
    surface: "panel" | "dialog" = "panel",
  ): Promise<void> {
    const root = this.workspaceRoot;
    if (!root || paths.length === 0) return;

    let client: DaemonClient;
    try {
      client = await this.daemon.ensureClient();
    } catch (e) {
      this.log.info(`run review unavailable (daemon: ${describeError(e)})`);
      this.notice("info", "审查变更暂时不可用：无法连接引擎");
      return;
    }

    const run = this.conversation.runs.find((r) => r.runId === runId);
    const statsByPath = new Map((runChangesOf(run)?.files ?? []).map((f) => [f.path, f]));
    const built =
      checkpointId === "" ? [] : await this.buildRunReviewFiles(client, root, checkpointId, paths, statsByPath);
    if (built.length > 0) {
      this.host.pushDesktop({
        type: "openRunReview",
        title: `审查变更 — ${built.length} 个文件`,
        runId,
        files: built,
        surface,
      });
      return;
    }
    // 请求的 checkpoint 下所有文件都与当前一致。典型现场：子任务的变更汇总是累积的
    //（包含父会话更早 run 写入的文件），而该子任务 checkpoint 的起点已包含这些改动，
    // 逐个比对全部「无差异」——旧逻辑静默退化成只打开第一个文件，看起来像审查丢了。
    // 退而逐文件回溯会话里上报过该文件的每个 run 的 checkpoint，直到找到有差异的基线
    //（与单击单个文件时 changedFileCheckpoint 的取基线方式同源，但覆盖全部路径）。
    const fallback = await this.buildRunReviewFilesAcrossCheckpoints(client, root, checkpointId, paths, statsByPath);
    if (fallback.length === 0) {
      this.notice("info", "没有可审查的差异：所选文件与基线一致");
      return;
    }
    this.host.pushDesktop({
      type: "openRunReview",
      title: `审查变更 — ${fallback.length} 个文件`,
      runId,
      files: fallback,
      surface,
    });
  }

  private async buildRunReviewFiles(
    client: DaemonClient,
    root: string,
    checkpointId: string,
    paths: string[],
    statsByPath: Map<string, { addedLines: number; removedLines: number }>,
  ): Promise<RunReviewFileRow[]> {
    const out: RunReviewFileRow[] = [];
    for (const rel of paths) {
      if (!isInsideWorkspaceRoot(root, rel)) continue;
      const base = await checkpointFileBase(client, checkpointId, rel, DIFF_BASE_MAX_BYTES);
      const current = await this.host.readWorkspaceFile(root, rel);
      const { row, unchanged } = runReviewFileRow(rel, base, current, statsByPath.get(rel));
      // 与基线一致的文件没有可审查的内容，跳过。
      if (!unchanged) out.push(row);
    }
    return out;
  }

  /**
   * Fallback for the "every file matches its checkpoint" case: per file, walk every run
   * in this conversation that reported the path (newest first) and diff against each
   * checkpoint until one differs — the same base a single-file click resolves to via
   * `changedFileCheckpoint`, but across all requested paths.
   */
  private async buildRunReviewFilesAcrossCheckpoints(
    client: DaemonClient,
    root: string,
    requestedCheckpointId: string,
    paths: string[],
    statsByPath: Map<string, { addedLines: number; removedLines: number }>,
  ): Promise<RunReviewFileRow[]> {
    const out: RunReviewFileRow[] = [];
    for (const rel of paths) {
      if (!isInsideWorkspaceRoot(root, rel)) continue;
      const candidates: string[] = [];
      const needle = posixRel(rel);
      for (let i = this.conversation.runs.length - 1; i >= 0; i -= 1) {
        const changes = runChangesOf(this.conversation.runs[i]);
        if (!changes || changes.checkpointId === "") continue;
        if (changes.files.some((f) => posixRel(f.path) === needle) && !candidates.includes(changes.checkpointId)) {
          candidates.push(changes.checkpointId);
        }
      }
      if (requestedCheckpointId !== "" && !candidates.includes(requestedCheckpointId)) {
        candidates.push(requestedCheckpointId);
      }

      const current = await this.host.readWorkspaceFile(root, rel);
      for (const cid of candidates) {
        const base = await checkpointFileBase(client, cid, rel, DIFF_BASE_MAX_BYTES);
        const { row, unchanged } = runReviewFileRow(rel, base, current, statsByPath.get(rel));
        if (!unchanged) {
          out.push(row);
          break;
        }
      }
      // Every known checkpoint already matches disk: nothing to diff for this file.
    }
    return out;
  }

  /**
   * 「在文件管理器中显示」 arrives from the same prose chips as {@link openFile}, so it needs the
   * same loose resolution: `renderer/components/ChatView.tsx` in a conclusion means the file this
   * conversation actually changed, not that literal path under the workspace root. Null means
   * "nothing to loosen" and leaves the caller's strict lookup (and its error) in charge.
   */
  async resolveLoosePath(rel: string): Promise<string | null> {
    const root = this.workspaceRoot;
    if (!root) return null;
    const literal = await resolveReadablePath(root, rel);
    const target = await this.reconcileOpenPath(root, rel, literal);
    if (target === (literal?.rel ?? rel)) return null;
    const resolved = await resolveReadablePath(root, target);
    return resolved && (await pathIsFile(resolved.abs)) ? resolved.rel : null;
  }

  async checkMarkdownLinks(requestedRoot: string, paths: readonly string[], exact = false): Promise<InvokeResult<"files:checkMarkdownLinks">> {
    const root = this.workspaceRoot;
    if (!root || !sameWorkspace(root, requestedRoot)) return [];
    const references = [...new Set(paths)].filter((rel) => typeof rel === "string" && rel !== "");
    if (exact) {
      // First-screen links need only filesystem probes. A missing reference must not make
      // the other links wait for the conversation-aware workspace search.
      const found = await Promise.allSettled(references.map(async (reference) => {
        const file = await findReadableFilePath(root, reference);
        return file && { reference, absolutePath: file.abs };
      }));
      return this.workspaceRoot === root
        ? found.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : [])
        : [];
    }
    const found: InvokeResult<"files:checkMarkdownLinks"> = [];
    for (const rel of references) {
      if (this.workspaceRoot !== root) return [];
      try {
        const literal = await resolveReadablePath(root, rel);
        if (!literal) continue;
        const target = await this.reconcileOpenPath(root, rel, literal);
        const resolved = target === literal.rel ? literal : await resolveReadablePath(root, target);
        if (resolved && (await pathIsFile(resolved.abs))) {
          found.push({ reference: rel, absolutePath: resolved.abs });
        }
      } catch {
        // One unreadable path must not discard valid links in the same Markdown block.
      }
    }
    return this.workspaceRoot === root ? found : [];
  }

  private async openFile(
    rel: string,
    line?: number,
    endLine?: number,
    openMode?: "diff" | "file",
  ): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) return;
    const resolved = await resolveReadablePath(root, rel);
    const openPath = await this.reconcileOpenPath(root, rel, resolved);
    if (openMode === "diff" || (openMode === undefined && line === undefined && !isHtmlFilePath(openPath))) {
      const changed = this.changedFileCheckpoint(openPath);
      if (changed) {
        const opened = await this.openChangedFileDiff(root, openPath, changed.checkpointId, changed.runId);
        if (opened) return;
        if (await this.openGitWorkingTreeDiff(root, openPath)) return;
      } else if (openMode === "diff") {
        // Explicit Show Diff on an untracked file: no checkpoint, so git is the only base.
        if (await this.openGitWorkingTreeDiff(root, openPath)) return;
        this.notice("info", "no diff base for this file (unchanged, and the workspace has no git history)");
      }
    }
    const target = await resolveReadablePath(root, openPath);
    if (!target || !(await pathIsFile(target.abs))) {
      // Opening the editor on a path that cannot exist only produces a red ENOENT panel;
      // say what is wrong instead of pretending the click worked.
      this.notice("error", `找不到这个文件：${rel}`);
      return;
    }
    this.host.pushDesktop({ type: "openFile", path: target.rel, line, endLine });
  }

  /**
   * Click targets come from prose, so they arrive in shorthand: a bare `run-activity.ts`
   * next to a list of changed files, or a stale `packages/old/path.ts`. When the literal
   * path is not on disk, fall back to the files this conversation changed (the reference
   * almost always means one of those), then to a loose workspace match anchored on the
   * directories this conversation wrote into. Without this a chip opens nothing and the
   * user reads it as "file not found".
   */
  private async reconcileOpenPath(
    root: string,
    rel: string,
    resolved: { rel: string; abs: string } | null,
  ): Promise<string> {
    const literal = resolved?.rel ?? rel;
    if (path.win32.isAbsolute(rel) || (resolved && (await pathIsFile(resolved.abs)))) return literal;
    // A change record can name a file the user deleted since; a real anchored copy beats it.
    const changed = this.changedPathMatching(rel);
    if (changed) {
      const changedTarget = await resolveReadablePath(root, changed);
      if (changedTarget && (await pathIsFile(changedTarget.abs))) return changedTarget.rel;
    }
    return (await this.host.matchWorkspaceFile?.(literal, this.anchorDirs())) ?? literal;
  }

  /**
   * Directories this conversation wrote into, newest run first.
   *
   * A conclusion writes `rev-1/decision-backlog.md` relative to the directory its script was
   * writing to (`…/SESSION-20261119/rev-1/…`), not relative to the workspace root. Session
   * output is often `.gitignore`d and always repeats the same tree, so neither a literal read
   * nor a unique-suffix match can resolve it — only these anchors can.
   */
  private anchorDirs(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string | undefined) => {
      if (!raw) return;
      for (const token of argsPathTokens(raw)) {
        if (seen.has(token)) continue;
        seen.add(token);
        out.push(token);
        if (out.length >= ANCHOR_TOKEN_LIMIT) return;
      }
    };
    const runs = this.conversation.runs;
    for (let i = runs.length - 1; i >= 0 && i >= runs.length - ANCHOR_RUN_LIMIT; i -= 1) {
      const run = runs[i];
      if (!run) continue;
      for (const file of run.changes?.files ?? []) add(file.path);
      for (const item of run.items) {
        if (item.kind === "tool" && item.argumentsJson) add(item.argumentsJson);
      }
    }
    return out;
  }

  /** Suffix / file-name match against every file this conversation reported, newest run first. */
  private changedPathMatching(rel: string): string | null {
    const needle = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
    const name = needle.slice(needle.lastIndexOf("/") + 1).toLowerCase();
    let suffixHit: string | null = null;
    let nameHit: string | null = null;
    for (let i = this.conversation.runs.length - 1; i >= 0; i -= 1) {
      for (const file of this.conversation.runs[i]?.changes?.files ?? []) {
        const p = file.path.replace(/\\/g, "/");
        if (p === needle) return p;
        if (!suffixHit && needle.includes("/") && p.toLowerCase().endsWith(`/${needle.toLowerCase()}`)) suffixHit = p;
        if (!nameHit && p.slice(p.lastIndexOf("/") + 1).toLowerCase() === name) nameHit = p;
      }
    }
    return suffixHit ?? nameHit;
  }

  /**
   * Which run owns `rel`, per the same fold the timeline card renders (summary, else rolled-up
   * per-call rows) — see `changed-file-checkpoint.ts` for why the fallback matters.
   */
  private changedFileCheckpoint(rel: string): { runId: string; checkpointId: string } | null {
    return findChangedFileCheckpoint(this.conversation.runs, rel);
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

  /**
   * Whole-file diff against the newest run checkpoint that reported `rel` — the same
   * base the FilesChanged card resolves. Used when the tool card's own args can't be
   * replayed onto disk (patch old-text mismatch). Returns false when no checkpoint
   * base is usable and the caller should fall back to a hunks-only preview rebuild.
   */
  private async tryCheckpointDiff(root: string, rel: string): Promise<boolean> {
    const changed = this.changedFileCheckpoint(rel);
    if (!changed) return false;
    try {
      return await this.openChangedFileDiff(root, rel, changed.checkpointId, changed.runId);
    } catch (e) {
      this.log.info(`checkpoint diff for ${rel} failed: ${describeError(e)}`);
      return false;
    }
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

  /**
   * Publish「这条流断了、正在续」（host-local, never touches `status`）。
   *
   * 只对焦点会话发出：一次断流弹在别的会话的画布上没有任何用处，而重连完成后会用 `null` 收尾。
   */
  private emitStreamState(
    runId: string,
    state: "reconnecting" | null,
    attempt = 0,
    max = 0,
  ): void {
    if (!runId) return;
    if (state === null) this.streamStateRuns.delete(runId);
    else this.streamStateRuns.add(runId);
    const applied = this.timeline.applyRunAction(runId, {
      type: "streamState",
      runId,
      state,
      attempt: state === null ? null : attempt || null,
      max: state === null ? null : max || null,
    });
    if (!applied || !applied.focused) return;
    this.post({
      type: "streamState",
      runId,
      state,
      attempt: state === null ? null : attempt || null,
      max: state === null ? null : max || null,
    });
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
    // Surface this session's queued parallel tasks after the timeline is in place.
    this.postParallelQueue();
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

  /**
   * Single ordered outbound gate. Every other message type flushes the buffer first, so ordering
   * (snapshot / streamEnded / frames / runEvent) is preserved.
   */
  private post(msg: HostToWebview): void {
    if (msg.type === "runEvent") {
      const mode = this.runEventFlushMode(msg.runId);
      this.runEventPost.push(msg.runId, msg.event, mode);
      return;
    }
    this.runEventPost.flush();
    this.host.post(msg);
  }

  /**
   * Cadence for one run's buffered rows, as resolved when its subscription opened.
   *
   * `replay` — the turn was already terminal: its rows are stored history the user only needs to
   * *see*, so they accumulate and land as one frame instead of animating in.
   * `live` — the turn is still executing and must keep the fixed beat, or the answer would look
   * stalled while tokens flow.
   *
   * An unknown run defaults to `live`, the tighter-bound cadence, so it can never sit buffered.
   */
  private runEventFlushMode(runId: string): RunEventFlushMode {
    return this.runEventModes.get(runId) ?? "live";
  }

  /** Drop a run's cadence and its handoff deadline together, so no timer outlives a stream. */
  private clearRunEventMode(runId: string): void {
    const timer = this.runEventGraceTimers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.runEventGraceTimers.delete(runId);
    }
    this.runEventModes.delete(runId);
  }

  /**
   * Initial cadence for a subscription. Only a run the daemon already reports as terminal and
   * that we are reading from seq 0 is `replay` — those rows cannot grow, so waiting for the whole
   * turn buys a single paint at no extra cost. Everything else (live turns, resumes from a
   * non-zero seq, runs not yet in the projection) streams on the fixed beat.
   */
  private initialFlushMode(runId: string, afterSeq: number): RunEventFlushMode {
    if (afterSeq !== 0) return "live";
    const run = normalizeConversationState(this.conversationForRun(runId).conversation).runs.find(
      (r) => r.runId === runId,
    );
    if (!run) return "live";
    return run.replay === true || isTerminalStatus(run.status) ? "replay" : "live";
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
    this.stopMirrorReconcileTimer();
    this.stopSubagentOverlayLiveness();
    this.closeSubagentOverlay();
    this.cancelAllRunStreams();
    for (const s of this.subagentStreams.values()) s.cancel();
    this.subagentStreams.clear();
    this.subagentStreamPending.clear();
    this.mirrorHealthPosted.clear();
    this.clearSubagentMirrorBackoff();
    this.activeListeners.clear();
    this.runEventPost?.dispose();
    for (const timer of this.runEventGraceTimers.values()) clearTimeout(timer);
    this.runEventGraceTimers.clear();
    this.runEventModes.clear();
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

type RunReviewFileRow = {
  path: string;
  original: string;
  modified: string;
  addedLines: number;
  removedLines: number;
  missing?: boolean;
};

/** Workspace-containment check shared by the run-review builders. */
function isInsideWorkspaceRoot(root: string, rel: string): boolean {
  const abs = path.resolve(root, rel);
  const relative = path.relative(root, abs);
  return !(relative === "" || relative.startsWith("..") || path.isAbsolute(relative));
}

/**
 * Decide the review row for one file. `unchanged` marks "checkpoint base matches disk —
 * there is nothing to review for this file under this checkpoint"; the multi-file
 * builders use it to skip (primary pass) or to try an older checkpoint (fallback pass).
 */
function runReviewFileRow(
  rel: string,
  base: CheckpointBaseResult,
  current: string | null,
  stats: { addedLines: number; removedLines: number } | undefined,
): { row: RunReviewFileRow; unchanged: boolean } {
  const counts = { addedLines: stats?.addedLines ?? 0, removedLines: stats?.removedLines ?? 0 };
  if (!base.ok) {
    if (current !== null) {
      return { row: { path: rel, original: "", modified: current, ...counts }, unchanged: false };
    }
    // No checkpoint base and nothing on disk: created and removed inside the same run.
    // Keep a row so the click explains itself instead of reporting an empty diff.
    return {
      row: { path: rel, original: "", modified: "", addedLines: 0, removedLines: 0, missing: true },
      unchanged: false,
    };
  }
  if (current === null) {
    return { row: { path: rel, original: base.base.text, modified: "", ...counts }, unchanged: false };
  }
  const unchanged = base.base.text === current;
  return { row: { path: rel, original: base.base.text, modified: current, ...counts }, unchanged };
}

