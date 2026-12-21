// UI-level view model of a conversation: runs, their timeline items and status.
// Produced by `reducer.ts` on both sides (host keeps the authoritative copy for
// notifications and re-initialisation; webview keeps a mirror for rendering).

import type { DesktopUiPrefs } from "./desktop-ui-prefs";
import type { FileChange, RunStatus, TodoEntry } from "./events";
import type { ModelInfo } from "./model-info";
import type { ModelPickerSource, ModelVendorId } from "./model-vendor";

export type { RunStatus } from "./events";

/**
 * Composer mode; maps 1:1 onto `ApprovalMode`
 * (ask → ASK, auto → AUTO, readonly → READ_ONLY, plan → PLAN).
 * `plan` used to mean READ_ONLY; since the daemon gained a real Plan mode it maps to PLAN.
 */
export type UiMode = "ask" | "auto" | "readonly" | "plan" | "debug";

/**
 * Composer 工具面（与 `UiMode`/ApprovalMode 正交）：
 * - `auto`：CreateRun tool_surface=0，服务端 intent 路由（算术/闲聊→Chat，写代码→Code）
 * - `chat`：零仓库工具，纯对话
 * - `code`：完整工程工具（grep/read/write…）
 */
export type UiToolSurface = "auto" | "chat" | "code";

export type PlanDecision = "pending" | "approved" | "edited" | "rejected";

export type QuestionsDecision = "pending" | "answered" | "skipped";

export type ModeSwitchDecision = "pending" | "approved" | "rejected";

export interface QuestionsOption {
  id: string;
  label: string;
}

/** One page in a multi-step Questions wizard (Cursor-style). */
export interface QuestionStep {
  prompt: string;
  options: QuestionsOption[];
  allowCustom: boolean;
  customOptionId: string;
  /** 该页可勾选多项；答案用「、」拼接后作为一页的答案。 */
  multiSelect?: boolean;
}

/** Cursor-style clarification card before Plan mode produces a plan. */
export interface QuestionsItem {
  kind: "questions";
  id: string;
  callId: string;
  /** Legacy single prompt; ignored when `steps` is non-empty. */
  prompt: string;
  options: QuestionsOption[];
  allowCustom: boolean;
  /** Letter/id for the free-text row (default `other`). */
  customOptionId: string;
  /** Legacy single-prompt page may also be multi-select. */
  multiSelect?: boolean;
  /** When set, UI paginates `1 of N` across steps. */
  steps?: QuestionStep[];
  decision: QuestionsDecision;
  answer: string | null;
}

/** `ModeSwitchRequested` card: agent proposes switching Composer mode. */
export interface ModeSwitchItem {
  kind: "modeSwitch";
  id: string;
  callId: string;
  targetMode: string;
  reason: string;
  decision: ModeSwitchDecision;
  continuationRunId: string | null;
}

/** `PlanProposed` card: the plan text plus the user's decision and the run that executes it. */
export interface PlanItem {
  kind: "plan";
  id: string;
  callId: string;
  planMarkdown: string;
  /** Daemon 落盘后的工作区相对路径（`.laji/plans/*.plan.md`）；旧 daemon 缺省。 */
  planPath?: string;
  decision: PlanDecision;
  /** Set once `PlanResolved` arrives with `approved = true`. */
  continuationRunId: string | null;
}

/** Emitted when a todo enters `in_progress` (Plan Build seed or `update_todos`). */
export interface TodoStartedItem {
  kind: "todoStarted";
  id: string;
  todoId: string;
  content: string;
  timestampMs: number;
}

/**
 * 一步「没有开始行就完成了」的痕迹行。
 *
 * 两种情况会让某个 todo 在时间线上彻底没有踪迹，看着像步骤消失了：
 * - 模型跳步：`pending` 直接标 `completed`，从没进过 `in_progress`；
 * - 续跑（`continue`）：上一次 run 里已经做完的步骤，这一段出场就是 `completed`。
 * `todoStarted` 只在「新进入 in_progress」时合成，这两种都不会有行，所以补一条明确的
 * 「已完成 / 已取消」行，保证卡片里的每一步在时间线上都对得上。
 */
export interface TodoFinishedItem {
  kind: "todoFinished";
  id: string;
  todoId: string;
  content: string;
  /** 跳过 `in_progress` 直接到达的终态。 */
  status: "completed" | "cancelled";
  timestampMs: number;
}

/** `SubagentStarted` / `SubagentFinished` pair; the child run is opened via history replay. */
export interface SubagentItem {
  kind: "subagent";
  id: string;
  childRunId: string;
  task: string;
  subagentKind: string;
  status: RunStatus;
  summaryLen: number;
}

export type ApprovalDecision = "pending" | "allowed" | "denied";
export type DecisionSource = "panel" | "notification" | "autoAllow" | "daemon";

/** 后端闸门给的风险等级（`laji-security` 的 `RiskLevel`）；未上送时字段缺省。 */
export type ApprovalRisk = "low" | "medium" | "high" | "critical";

/** 线协议上是字符串（旧 daemon 为空串）；未知值一律当「无风险信息」。 */
export function approvalRiskFromWire(risk: string): ApprovalRisk | undefined {
  return risk === "low" || risk === "medium" || risk === "high" || risk === "critical" ? risk : undefined;
}

export interface ApprovalInfo {
  callId: string;
  toolName: string;
  argumentsJson: string;
  reason: string;
  /** Unified diff from the daemon; empty when the tool has no preview. */
  preview: string;
  /** 命中来源：`security:{gate}` / `security:mcp_grant` / `policy:approval`；空 = 未知。 */
  source?: string;
  risk?: ApprovalRisk;
  /** 距审批截止的剩余秒数（事件到达时）；0 / 缺省 = 未知。到点按拒绝处理。 */
  timeoutSecs?: number;
  decision: ApprovalDecision;
  decidedBy?: DecisionSource;
}

/** Optional Side spill / hydration metadata from `ToolCallFinished.side_evidence`. */
export interface SideEvidenceMeta {
  bundleId: string;
  artifactRelPath: string;
  totalBytes: number;
  /** Harness primary token before 「查询返回」; prefer over scanning prior MCP args. */
  originLabel: string;
}

export interface ToolItem {
  kind: "tool";
  id: string;
  callId: string;
  toolName: string;
  argumentsJson: string;
  state: "running" | "awaiting" | "ok" | "failed";
  output: string;
  outputBytes: number;
  durationMs: number;
  startedAtMs: number;
  /** Side spill bundle metadata when the daemon attached `side_evidence`. */
  sideEvidence?: SideEvidenceMeta;
  /** Unified diff from the daemon at tool start; empty for non-write tools. */
  writePreview?: string;
  /**
   * `ToolArgsStreaming`: the model is still emitting this call's argument JSON, so `argumentsJson`
   * is empty and no path is known yet. Set until `tool_started` replaces the row.
   */
  argsStreaming?: boolean;
  /** Latest `ToolCallProgress.phase` from the daemon while running. */
  progressPhase?: string;
  /** Latest progress detail (e.g. "indexing workspace", "scanned 128 files"). */
  progressDetail?: string;
  /** Accumulated progress detail history for multi-step tools (deduped consecutive, capped). */
  progressSteps?: string[];
  progressDone?: number;
  progressTotal?: number;
  approval?: ApprovalInfo;
  /**
   * 模型给这次调用写的动作短语（内置工具的 `intent` 参数），UI 拿它当步骤行标题。
   * 旧事件不带时由前端从 `argumentsJson` 里自救。
   */
  intent?: string;
}

export interface AssistantItem {
  kind: "assistant";
  id: string;
  text: string;
}

/** Model reasoning (`AssistantDelta.kind = REASONING`), rendered as a folded "thinking" block. */
export interface ReasoningItem {
  kind: "reasoning";
  id: string;
  text: string;
  /** Wall-clock ms when the first reasoning delta arrived (for “Thought for 1s”). */
  startedAtMs?: number;
}

/**
 * `ReasoningFinished`: this turn's reasoning segment closed. **Renders no row.**
 *
 * It only exists to move the timeline tail off the Think row — every "is this row still the
 * live tail" check in the stream is `last.id === item.id`, so an inert item after the
 * reasoning row is enough to (a) stop the Think shimmer, (b) end an explore burst, and
 * (c) let the tail fall through to 「规划下一步」 while the model is still streaming
 * tool-call arguments. No renderer needs to know about it beyond skipping it.
 */
export interface ReasoningFinishedItem {
  kind: "reasoningFinished";
  id: string;
  /** `tool_call` | `stream_end`. */
  reason: string;
  reasoningBytes: number;
  /**
   * Wall-clock ms of the closing event. Lets the Think row collapse to 「Thought for Ns」
   * immediately instead of waiting for the next tool event to derive the duration.
   */
  endedAtMs: number;
}

/** `CheckpointRestored`: the workspace was rolled back to a checkpoint of this run. */
export interface CheckpointRestoredItem {
  kind: "checkpointRestored";
  id: string;
  checkpointId: string;
  undoCheckpointId: string;
  restored: number;
  deleted: number;
  skipped: number;
  failed: number;
}

export interface ErrorItem {
  kind: "error";
  id: string;
  code: string;
  message: string;
}

/** Approval that arrived without a preceding `tool_started` for the same call (defensive path). */
export interface StandaloneApprovalItem {
  kind: "approval";
  id: string;
  approval: ApprovalInfo;
}

/** Event of a payload type this build does not model; rendered as a generic, folded card. */
export interface GenericEventItem {
  kind: "event";
  id: string;
  payloadName: string;
  detailJson: string;
  timestampMs: number;
}

/** `FilesChanged` event: per-call entries stay in the timeline; the summary is also lifted to `RunView.changes`. */
export interface FilesChangedItem {
  kind: "filesChanged";
  id: string;
  checkpointId: string;
  files: FileChange[];
  isSummary: boolean;
}

export interface ContextCompactedItem {
  kind: "contextCompacted";
  id: string;
  beforeTokens: number;
  afterTokens: number;
  messagesBefore: number;
  messagesAfter: number;
  summarizedByModel: boolean;
  prunedChars?: number;
  collapsedReads?: number;
  cacheAwareSummary?: boolean;
  compactionId?: string;
  strippedImages?: number;
  downsampledImages?: number;
  omittedImagePaths?: string[];
}

/** Memory write row (remember / forget / correct / digest / extract). */
export interface MemoryWrittenItem {
  kind: "memoryWritten";
  id: string;
  action: string;
  outcome: string;
  note: string;
  entryId: string;
  reason: string;
}

export interface ContextBreakdownItem {
  kind: "contextBreakdown";
  id: string;
  requestPressureTokens: number;
  staticPrefixTokens: number;
  dynamicContextTokens: number;
  historyTokens: number;
  maxContextTokens: number;
  pressureRatio: number;
  estimatedFromProvider: boolean;
  recentActions: string[];
}

/** Latest `QueryRefined` snapshot: search queries used for index pre-retrieval. */
export interface QueryRefinedItem {
  kind: "queryRefined";
  id: string;
  searchQueries: string[];
  intent: string;
  byModel: boolean;
}

/** `IntentRouted`: requested vs effective tool surface and merged intent. */
export interface IntentRoutedItem {
  kind: "intentRouted";
  id: string;
  requestedSurface: string;
  effectiveSurface: string;
  intent: string;
  tier: number;
  reasons: string[];
  suppressRepoTools: boolean;
}

export interface ToolResultPrunedItem {
  kind: "toolResultPruned";
  id: string;
  callId: string;
  charsBefore: number;
  charsAfter: number;
  originalHash: string;
}

/** Tool/turn/wall-clock budget exhausted — show Cursor-style Resume bar. */
export type BudgetLimitKindName = "tool" | "turn" | "wall";

export interface BudgetLimitItem {
  kind: "budgetLimit";
  id: string;
  used: number;
  max: number;
  limitKind: BudgetLimitKindName;
}

export type RunItem =
  | ToolItem
  | AssistantItem
  | ReasoningItem
  | ReasoningFinishedItem
  | ErrorItem
  | StandaloneApprovalItem
  | GenericEventItem
  | FilesChangedItem
  | ContextCompactedItem
  | MemoryWrittenItem
  | ContextBreakdownItem
  | QueryRefinedItem
  | IntentRoutedItem
  | ToolResultPrunedItem
  | CheckpointRestoredItem
  | QuestionsItem
  | ModeSwitchItem
  | PlanItem
  | TodoStartedItem
  | TodoFinishedItem
  | SubagentItem
  | ModelFallbackItem
  | McpConnectorExcludedItem
  | MediaRejectedItem
  | BudgetLimitItem;

export interface RunMetrics {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  wallMs: number;
  /** Micro-USD estimate (1 USD = 1_000_000); 0 when unknown (older daemon or unpriced model). */
  costUsdMicros: number;
  /** Prompt-cache hits, included in `inputTokens`. */
  cacheReadTokens: number;
  /** At least one model response came from the daemon's local response cache. */
  cached: boolean;
  /** Model profile that served the run ("" when the request bypassed profiles). */
  profile: string;
  modelCalls: number;
}

/** `ModelFallback` in the timeline: the gateway moved the run to another profile. */
export interface ModelFallbackItem {
  kind: "modelFallback";
  id: string;
  fromProfile: string;
  toProfile: string;
  fromModel: string;
  toModel: string;
  reason: string;
}

/** MCP tool excluded for this run after invalid schema (one tool per event). */
export interface McpConnectorExcludedItem {
  kind: "mcpConnectorExcluded";
  id: string;
  server: string;
  toolName: string;
  reason: string;
  toolsRemoved: number;
}

/** Media Plane rejected an attachment for this run. */
export interface MediaRejectedItem {
  kind: "mediaRejected";
  id: string;
  path: string;
  reason: string;
}

export interface RunMeta {
  runId: string;
  /** Text as typed by the user (without the appended selection block). */
  prompt: string;
  parentRunId: string | null;
  mode: UiMode | null;
  /** `ModelOption.id` used for this run; null when unknown (history replay). */
  modelId: string | null;
  explicitPaths: string[];
  openFilesCount: number;
  /** Selection sent via `ContextHints.selections`, if any (display only; the daemon injects the text). */
  selection: { path: string; startLine: number; endLine: number } | null;
  createdAtMs: number;
  /** True when loaded from history (StreamRun replay) rather than created in this panel. */
  replay: boolean;
  /**
   * Started as a parallel multitask branch (`SendOptions.parallel`). Timeline
   * placement must not be inferred from how many siblings happen to be running,
   * or branches move between the pill and the main timeline as they finish.
   */
  parallel?: boolean;
  /**
   * Delegated sub-agent child run (`builtin:spawn_subagent`; daemon `RunSummary.kind` =
   * SUBAGENT). This is the identity SSOT for "fold this run into its parent's card" —
   * timeline merging must never sniff the prompt for it: a live mirror row carries
   * `subtaskModalPrompt(task)`, a replayed row carries the daemon's `# Handoff pack` prompt,
   * and only this flag is true on both. `isSubagentHandoffPrompt` stays as the fallback for
   * rows built before the flag existed.
   */
  subagent?: boolean;
  /** Set when CreateRun.schedule_job_id was non-empty (automation run). */
  scheduleJobId?: string | null;
}

/**
 * Health of the host↔daemon event stream for one run. Host-local: the daemon never sends it.
 *
 * `reconnecting`: the stream broke and the host is resuming it from `lastSeq`. The projection
 * stays non-terminal — a run that is being resumed is not an error yet, and painting it failed
 * is what made a two-second hiccup read like a dead session.
 *
 * 重连窗口用尽不再进入本状态：那一步仍旧发 `streamEnded`（run 落 `failed` + `streamError`），
 * 由既有的「继续工作」暂停尾行（`isStreamInterruptedRun`）接管，不另造一套暂停语义。
 */
export type RunStreamState = "reconnecting";

export interface RunView extends RunMeta {
  status: RunStatus;
  items: RunItem[];
  metrics: RunMetrics | null;
  error: { code: string; message: string } | null;
  lastSeq: number;
  endedAtMs: number | null;
  /** Set when the gRPC stream closed abnormally (not a daemon RunError). */
  streamError: string | null;
  /** Live stream health while the run has no terminal status; null once healthy again. */
  streamState?: RunStreamState | null;
  /**
   * Attempt number of the current reconnect (1-based), and the window it belongs to.
   * Only meaningful while `streamState === "reconnecting"`; null otherwise.
   */
  streamAttempt?: number | null;
  streamAttemptMax?: number | null;
  /**
   * Mirror stream health for a delegated child run: the host never opened, or lost,
   * the child's live event path while it is still non-terminal. Set by
   * `subagentMirrorHealth`; the card must then present a neutral/desynced state instead
   * of a specific action it cannot back with content.
   */
  mirrorDesynced?: boolean;
  /** Latest context breakdown snapshot for the Context panel. */
  contextBreakdown: ContextBreakdownItem | null;
  /** Latest query refine snapshot (search queries for pre-retrieval). */
  queryRefined: QueryRefinedItem | null;
  /** Most recent context compaction event (for Context panel). */
  lastCompaction: ContextCompactedItem | null;
  /** End-of-run `FilesChanged` summary (checkpoint + merged file list); null until the daemon sends it. */
  changes: { checkpointId: string; files: FileChange[] } | null;
  /** Most recent `CheckpointRestored` for this run; null when it was never rolled back. */
  restored: { checkpointId: string; undoCheckpointId: string; failed: number } | null;
  /** Latest `TodosUpdated` list (full replacement); empty until the model calls `update_todos`. */
  todos: TodoEntry[];
}

export interface CompactionArchivePayload {
  compactionId: string;
  runId: string;
  createdAtMs: number;
  messagesBeforeJson: string;
  replacedMiddleJson: string;
  summaryText: string;
}

export interface ConversationState {
  runs: RunView[];
}

export const EMPTY_CONVERSATION: ConversationState = { runs: [] };

export interface HistoryRun {
  runId: string;
  prompt: string;
  status: RunStatus;
  createdAtMs: number;
  parentRunId: string | null;
  /** Effective approval mode / model of the original run; null when the daemon predates `RunSummary.approval_mode` / `model`. */
  mode: UiMode | null;
  modelId: string | null;
  /** True for runs created by `builtin:spawn_subagent` (listed only when the host asks for them). */
  subagent: boolean;
}

/** `CheckpointSummary` for the history panel. */
export interface CheckpointEntry {
  checkpointId: string;
  label: string;
  createdAtMs: number;
  fileCount: number;
}

export type ConnectionStatus = "connecting" | "starting" | "connected" | "disconnected";

export interface ConnectionState {
  status: ConnectionStatus;
  version: string | null;
  socketPath: string;
  detail: string | null;
  /** Epoch ms when status entered `disconnected`; cleared on recovery. */
  disconnectedSinceMs?: number | null;
}

/**
 * Selectable model in the composer. `id` is `provider/model_id`, or `""` for
 * "let the daemon apply its `config.toml [model]` defaults".
 */
export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  modelId: string;
  baseUrl: string;
  /** Composer picker: yellow label when `custom`. */
  pickerSource?: ModelPickerSource;
  /** Composer picker: mini vendor logo. */
  vendorId?: ModelVendorId;
  /**
   * Composer picker: the provider's product name as the user sees it in Settings (e.g.
   * “OpenRouter”). `vendorId` only has 12 logo buckets, so 29 of the 41 catalog providers
   * would all land under “自定义”; the group header prefers this label when present.
   */
  vendorLabel?: string;
  /**
   * Daemon catalog capability: the model can emit reasoning blocks. `false` means the run can
   * never produce a `Think` row, so the stream must not show the live Think placeholder shell
   * (it would vanish into a `Note` row). `undefined` = unknown → keep the legacy placeholder.
   */
  supportsReasoning?: boolean;
  /**
   * Composer picker: product info shown in the row (consumption multiplier, promo tag) and in
   * the hover card (one-line positioning, context window, price). Absent = unknown model → the
   * picker shows the name only instead of inventing numbers.
   */
  info?: ModelInfo;
}

export type { ModelPickerSource, ModelVendorId } from "./model-vendor";

export const DAEMON_DEFAULT_MODEL_ID = "";

/** Composer model picker: route by approval mode via daemon `[model.routing.by_approval_mode]`. */
export const AUTO_MODEL_ID = "auto";

/** `ModelOption.id` for a named daemon profile (`ModelSpec.profile`). */
export const PROFILE_MODEL_ID_PREFIX = "profile:";

export function profileModelId(name: string): string {
  return `${PROFILE_MODEL_ID_PREFIX}${name}`;
}

export interface PanelConfig {
  workspaceName: string;
  workspaceRoot: string | null;
  /** Models offered in the composer picker; always contains the daemon-default entry first. */
  models: ModelOption[];
  defaultMode: UiMode;
  /** Composer 工具面默认项；`auto` = 智能路由。 */
  defaultToolSurface: UiToolSurface;
  /** `ModelOption.id` preselected for new sessions (from `nerve.agent.model.*`). */
  defaultModelId: string;
  /** 当前工作区选中的思考档位（budget tokens）；null = 未显式选择。 */
  globalEffort?: number | null;
  /** 当前工作区按模型记忆的档位覆盖；切工作区时整份下发。 */
  modelEfforts?: Record<string, number>;
  /** Online MCP connectors available in the composer picker. */
  connectors?: ComposerConnectorOption[];
  /**
   * Agent-window UI switches mirrored through `{dataRoot}/desktop-ui-prefs.json`.
   * Absent = no Agent has published yet; the webview keeps its component defaults.
   */
  uiPrefs?: DesktopUiPrefs;
}

/** Skill entry in the composer add menu. */
export interface ComposerSkillOption {
  name: string;
  description: string;
}

/** Expert persona in the composer / workspace add menu. */
export interface ComposerExpertOption {
  id: string;
  name: string;
  description: string;
  /** `team` = multi-agent expert team entry; omitted/"expert" = standalone expert. */
  kind?: "expert" | "team";
}

/** MCP connector entry in the composer add menu (Cursor-style toggle list). */
export type ComposerConnectorStatus = "online" | "error" | "pending";

export type ComposerConnectorScope = "user" | "project";

export interface ComposerConnectorOption {
  name: string;
  /** Secondary line under the name (tool count, transport, or error snippet). */
  description: string;
  status: ComposerConnectorStatus;
  /** Shown next to the status dot (e.g. daemon startup error). */
  statusDetail?: string;
  scope?: ComposerConnectorScope;
}

export interface EditorSelection {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  text: string;
}

/** Active editor state mirrored into the composer so the user sees what will be attached. */
export interface EditorContext {
  /** Workspace-relative path with `/` separators; null when the active document is outside the workspace. */
  path: string | null;
  languageId: string;
  selection: EditorSelection | null;
}

export const EMPTY_EDITOR_CONTEXT: EditorContext = { path: null, languageId: "", selection: null };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Runs that reported metrics. */
  runs: number;
  /** Summed `RunMetrics.costUsdMicros`; 0 when no run carried a price. */
  costUsdMicros: number;
  cacheReadTokens: number;
}

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, runs: 0, costUsdMicros: 0, cacheReadTokens: 0 };

/** Micro-USD → display string; below one cent the value keeps 4 decimals so small runs do not read as free. */
export function formatUsd(micros: number): string {
  const usd = micros / 1_000_000;
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
