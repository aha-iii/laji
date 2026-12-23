// Typed message protocol between the extension host and the chat webview.
//
// Both directions are plain JSON objects with a `type` discriminator. Decoding
// validates the shape of every message so a malformed post (e.g. from an
// outdated webview bundle after an upgrade) is rejected instead of throwing
// deep inside a handler.

import type { RunEvent } from "./events";
import type { ToolCancelModeProto } from "./protocol";
import type { RunStatus } from "./events";
import type { UiMemoryPolicy, UiRunPolicyId, UiSandboxScope } from "./run-policy";
import { UI_MEMORY_POLICIES, UI_SANDBOX_SCOPES } from "./run-policy";
import type {
  ApprovalDecision,
  ApprovalInfo,
  CheckpointEntry,
  ConnectionState,
  ConversationState,
  DecisionSource,
  EditorContext,
  HistoryRun,
  ModeSwitchItem,
  PanelConfig,
  PlanDecision,
  PlanItem,
  QuestionsItem,
  RunMeta,
  RunStreamState,
  UiMode,
  UiToolSurface,
} from "./model";

// ---------------------------------------------------------------------------
// Host → Webview
// ---------------------------------------------------------------------------

/**
 * 一条等着用户回应的待办 + 它属于哪个会话。
 *
 * 主进程保留最多 32 个会话的时间线，但帧只推 focused 的那一个。右下角待办坞要能显示**非当前
 * 会话**的待办——否则切走之后那条 run 就卡在原地，用户既看不见也回不了。`sessionRootRunId`
 * 供「点卡片切过去」，`sessionTitle` 供卡片上标明来源会话。
 *
 * 四种阻塞型卡片共用这一个列表：审批、计划、提问、模式切换。它们都是「不回答就跑不下去」的
 * 东西，分四个落点必然漏看，所以汇总层只区分 `kind`，不区分通道。
 */
export type CrossSessionAttention =
  | { kind: "approval"; sessionRootRunId: string; sessionTitle: string | null; runId: string; approval: ApprovalInfo }
  | { kind: "plan"; sessionRootRunId: string; sessionTitle: string | null; runId: string; plan: PlanItem }
  | { kind: "questions"; sessionRootRunId: string; sessionTitle: string | null; runId: string; item: QuestionsItem }
  | { kind: "modeSwitch"; sessionRootRunId: string; sessionTitle: string | null; runId: string; item: ModeSwitchItem };

/** One parallel task held in the main-process queue (concurrency limit reached). */
export interface ParallelQueueItem {
  id: string;
  prompt: string;
  enqueuedAtMs: number;
}

/**
 * 一个 run 的权威水位：真相源（daemon 事件日志）里当前最大的 `event_seq`。
 *
 * 「水位」这个词是刻意的取舍——它只描述**位置**，不描述**内容**。客户端只需要知道
 * 自己是否持有一个连续前缀、以及该前缀落后权威值多少；内容永远回真相源取。
 * 这与 Kafka consumer offset 是同一种契约：offset 不携带消息，只标记进度。
 */
export interface ProjectionWatermark {
  runId: string;
  maxSeq: number;
}

export type HostToWebview =
  | {
      type: "init";
      config: PanelConfig;
      connection: ConnectionState;
      conversation: ConversationState;
      parentRunId: string | null;
      mode: UiMode;
      /** Composer 运行策略；缺省由 `mode` 推导。 */
      runPolicy?: UiRunPolicyId;
      /** 沙箱 scope（只读 / 全部权限）；缺省由 `runPolicy` 或 `mode` 推导。 */
      sandboxScope?: UiSandboxScope;
      /** Composer 记忆档位；缺省 = inherit（等价现状）。 */
      memoryPolicy?: UiMemoryPolicy;
      /** 缺省 = `auto`（旧 host 未传时 webview 回退）。 */
      toolSurface?: UiToolSurface;
      modelId: string;
      editor: EditorContext;
      /** True when the host deliberately cleared the timeline (new session / workspace draft). */
      resetSession?: boolean;
      /** Only when the user opened a blank draft — never on replay or sidebar re-open. */
      forceSessionReset?: boolean;
      /**
       * The host is restoring a session on this boot, so the empty `conversation` here is
       * 「还没到」而不是「就是空的」。设置后渲染端按住首页/草稿页，直到快照把会话顶上来 ——
       * 否则面板会先画一帧草稿页、再跳到目标会话（VS Code 面板的历史行为）。
       * 只由 init 携带；恢复路径随后的 snapshot 不重复标记。
       */
      bootSession?: boolean;
      /** Desktop: describes the `conversation` in this same message; see `DesktopSessionView`. */
      sessionView?: DesktopSessionView;
      /** 所有保留会话里的待回应卡片（审批 / 计划 / 提问 / 模式切换）；缺省 = 只有前端已知的那些。 */
      crossAttention?: CrossSessionAttention[];
    }
  | { type: "config"; config: PanelConfig }
  /** 界面语言变更（设置里的 `locale`）；webview 收到后无需重载即可换文案。 */
  | { type: "locale"; locale: string }
  | { type: "connection"; connection: ConnectionState }
  | { type: "editorContext"; editor: EditorContext }
  | {
      type: "snapshot";
      conversation: ConversationState;
      parentRunId: string | null;
      /** True when the host deliberately cleared the timeline (new session / workspace draft). */
      resetSession?: boolean;
      /**
       * 这些轮的 `items` 本帧空着，因为渲染端手里已经有一模一样的一份（主机按轮记着上次发出去的摘要）。
       *
       * 为而不只是省字节：桌面路径的合并（`bootstrapFromUntrustedCache`）本来就以内已有的投影为准，
       * 所以以前每帧白白序列化 + 结构化克隆的 MB 级行数据到了渲染端也会被丢掉。渲染端看到这个字段时，
       * 把 `items` 空的轮次当成「沿用上一份」，而不是「这轮被清空了」。
       */
      itemsOmitted?: string[];
      /** Only when the user opened a blank draft — never on replay or sidebar re-open. */
      forceSessionReset?: boolean;
      /** Desktop: describes the `conversation` in this same message; see `DesktopSessionView`. */
      sessionView?: DesktopSessionView;
      /** 所有保留会话里的待回应卡片（审批 / 计划 / 提问 / 模式切换）；缺省 = 只有前端已知的那些。 */
      crossAttention?: CrossSessionAttention[];
    }
  | { type: "runCreated"; run: RunMeta; status?: RunStatus }
  /** Main queued a parallel task because the concurrency limit was reached. */
  | { type: "parallelQueued"; items: ParallelQueueItem[] }
  | { type: "runEvent"; runId: string; event: RunEvent }
  /**
   * Coalesced `runEvent`s for one run, in order (see SessionController.post).
   * Long-session replays are tens of thousands of events; one message + one
   * renderer commit per event is what froze the UI. Semantically identical to
   * receiving each event as its own `runEvent` message.
   */
  | { type: "runEventBatch"; runId: string; events: RunEvent[] }
  /**
   * 权威水位对账（K8s informer「无条件 relist」的等价物）：主机告诉渲染器每个 run
   * 当前的最大 `event_seq`。渲染器据此比对本地投影水位 —— 落后即请求差额重放
   * （`requestReplay`），而不是继续拿一份静默发散的旧投影渲染。
   *
   * 为什么是「主机下发权威值」而不是「渲染器上报水位」：对账必须有一个双方都能观测的
   * 参考量，而真相源（daemon 事件日志）只有主机侧可达。渲染器上报的水位只能证明
   * 「我收到过什么」，主机下发的 `maxSeq` 才能证明「我本应收到什么」。
   */
  | { type: "projectionCheck"; seqs: ProjectionWatermark[] }
  /**
   * 主机告诉渲染端：下面这些已存在的轮次**尚未请求回放**（懒加载把它们推迟了）。
   *
   * 因此 `lastSeq === 0 && items.length === 0` 有两种含义，必须由主机区分开：「还没要」与
   * 「正在路上」。滚动保持/置底与轮次占位都依赖这个区分 —— 把「还没要」当成「在路上」会让
   * 面板一直按着不放，直到安全上限才放出一次。
   */
  | { type: "historyDeferred"; runIds: string[] }
  | { type: "streamEnded"; runId: string; error: string | null }
  /**
   * The host's own view of this run's event stream. `null` = healthy (or resumed).
   * Kept separate from `streamEnded`: a paused stream must not convulse the run into `failed`.
   */
  | {
      type: "streamState";
      runId: string;
      state: RunStreamState | null;
      attempt?: number | null;
      max?: number | null;
    }
  | { type: "runPrepareReplay"; runId: string; status: RunStatus }
  /**
   * Health of a delegated child run's mirror stream. `desynced: true` means the host could
   * not open (or lost) the child's live event path while the child is still non-terminal —
   * the UI must stop deriving a specific live action from a projection it knows is stale.
   */
  | { type: "subagentMirrorHealth"; runId: string; desynced: boolean }
  | { type: "approvalDecided"; runId: string; callId: string; decision: Exclude<ApprovalDecision, "pending">; source: DecisionSource }
  /** The plan decision was sent to the daemon (ApproveTool succeeded); `PlanResolved` follows on the stream. */
  | { type: "planDecided"; runId: string; callId: string; decision: Exclude<PlanDecision, "pending"> }
  | { type: "modeSwitchDecided"; runId: string; callId: string; decision: "approved" | "rejected" }
  | { type: "questionsDecided"; runId: string; callId: string; decision: "answered" | "skipped"; answer: string | null }
  /** Host changed Composer mode (e.g. after an approved `switch_mode` to plan). */
  | { type: "modeChanged"; mode: UiMode }
  | { type: "runPolicyChanged"; runPolicy: UiRunPolicyId }
  | { type: "sandboxScopeChanged"; sandboxScope: UiSandboxScope }
  | { type: "memoryPolicyChanged"; memoryPolicy: UiMemoryPolicy }
  | { type: "toolSurfaceChanged"; toolSurface: UiToolSurface }
  | { type: "session"; parentRunId: string | null }
  | { type: "modelSelected"; modelId: string }
  | { type: "history"; runs: HistoryRun[] }
  /** Cursor-style session tab strip for the current workspace (grouped by chat session). */
  | { type: "sidebarRuns"; runs: import("./run-list").RunListEntry[]; error: string | null }
  /** Answer to `requestCheckpoints` (ListCheckpoints); `error` set when the RPC failed. */
  | { type: "checkpoints"; runId: string; checkpoints: CheckpointEntry[]; error: string | null }
  | { type: "notice"; level: "info" | "error"; message: string }
  | { type: "sending"; active: boolean }
  /** Result of `shareSession`; `url` set to the exported HTML file path when save succeeded. */
  | { type: "shareLink"; url: string | null; error: string | null }
  /** Result of `pickFile` request; `path` is null when the picker was dismissed. */
  | { type: "filePicked"; path: string | null }
  /** Answer to `searchFiles` for the inline `@` mention picker. */
  | { type: "fileSearchResults"; requestId: number; paths: string[]; error: string | null }
  /** Answer to `readAttachmentPreview` for inline image cards in the chat UI. */
  | { type: "attachmentPreviewResult"; requestId: number; dataUrl: string | null; error: string | null }
  /** Answer to `savePaste` with workspace-relative paths. */
  | { type: "savePasteResult"; requestId: number; paths: string[]; error: string | null }
  /** Answer to `loadModelInteractions` for Session Inspector TO MODEL cards. */
  | {
      type: "modelInteractionsResult";
      requestId: number;
      available: boolean;
      path: string | null;
      records: unknown[];
      error: string | null;
    }
  /** Skills + MCP connectors + experts for composer / workspace add menu. */
  | {
      type: "composerCatalog";
      skills: import("./model").ComposerSkillOption[];
      connectors: import("./model").ComposerConnectorOption[];
      experts: import("./model").ComposerExpertOption[];
      /** Installed + bundled expert ids the registry marks enabled. */
      enabledExpertIds: string[];
      /** Set when a catalog source could not be read; the lists are then a partial/empty view. */
      error: string | null;
    }
  /** Current workspace + session tool picks for composer chips. */
  | {
      type: "toolSelection";
      sessionKey: string;
      skills: string[];
      connectors: string[];
      /** Selected expert ids (empty = no expert persona for this session). */
      experts: string[];
      workspaceSkills: string[];
      workspaceConnectors: string[];
      workspaceExperts: string[];
    }
  /** Answer to `requestCompactionArchive`. */
  | {
      type: "compactionArchive";
      compactionId: string;
      archive: import("./model").CompactionArchivePayload | null;
      error: string | null;
    }
  /**
   * Sub-agent run opened in a modal overlay; does not replace the parent session timeline.
   * A **full snapshot** (keyframe): sent on open, on terminal, and periodically while streaming,
   * so the incremental frames below can never leave the modal stale until it is reopened.
   */
  | {
      type: "subagentDetail";
      open: boolean;
      runId: string;
      conversation: ConversationState;
      error: string | null;
    }
  /**
   * Incremental overlay frame: events applied to the open child run since the last frame.
   * The modal is a second timeline, so a snapshot per frame costs O(items) per frame on both
   * sides; deltas keep a streaming child run proportional to what actually changed.
   */
  | { type: "subagentDetailEvents"; runId: string; events: RunEvent[] }
  /**
   * Follow-up IPC frame after a trimmed snapshot: middle segment of a run's items.
   * Initial snapshot carries head+tail; pages fill the gap in order.
   */
  | {
      type: "timelineRunPage";
      runId: string;
      pageIndex: number;
      totalPages: number;
      items: import("./model").RunItem[];
      omittedMiddle: boolean;
    }
  /** Scroll/focus a run row in the main timeline (desktop: sub-agent opens inline). */
  | { type: "focusRun"; runId: string }
  /** VS Code: show/hide the right-edge floating tool rail. */
  | { type: "setFloatToolRail"; visible: boolean }
  /** VS Code: flip floating tool rail visibility (Command Palette / keybinding). */
  | { type: "toggleFloatToolRail" };

/** Max run items in the first init/snapshot frame (head+tail when exceeded). */
export const IPC_SNAPSHOT_MAX_ITEMS_PER_RUN = 200;

/** Follow-up pages after the initial snapshot frame. */
export const IPC_RUN_ITEMS_PAGE_SIZE = 100;

/**
 * Desktop session pane state. Always shipped *inside* an init/snapshot message and always
 * describing that message's `conversation` — the pair is produced by a single function in the
 * main process, so `phase: "ready"` can never arrive alongside an empty timeline (which used
 * to render the home screen underneath a session title).
 *
 * There is no transition counter: the main process owns which session is focused and simply
 * does not send frames for a load the user has already navigated away from.
 */
export interface DesktopSessionView {
  phase: "draft" | "loading" | "ready" | "error";
  sessionRootRunId: string | null;
  draftId: string | null;
  title: string | null;
  /** Run ids in the accompanying `conversation`; lets the renderer assert the pairing. */
  runIds: readonly string[];
  error: string | null;
  /**
   * Where the accompanying rows came from. `cache` marks an optimistic disk-cache paint that a
   * daemon replay will replace; it can only appear with `phase: "loading"`.
   */
  origin: "daemon" | "cache" | "live";
}

// ---------------------------------------------------------------------------
// Webview → Host
// ---------------------------------------------------------------------------

export type ApprovalChoice = "allow" | "deny" | "allowAll";

export interface ApproveOptions {
  /** Tool approval: partial hunk accept → edited arguments JSON. */
  editedArgumentsJson?: string;
}

/** Plan card actions; `edit` carries the user's plan text (`ApproveToolRequest.edited_plan`). */
export type PlanChoice = "approve" | "reject" | "edit";

/** Mode switch card actions. */
export type ModeSwitchChoice = "approve" | "reject";

export interface SendOptions {
  /** Attach the active editor file via `ContextHints.explicit_paths`. */
  attachActiveFile: boolean;
  /** Send the current editor selection via `ContextHints.selections`. */
  attachSelection: boolean;
  /** CreateRun while another run is still active (multitask fork). */
  parallel?: boolean;
  /**
   * 忙时排队的语义开关（配合 `parallel`）：true = 这条只作为「发送意图」进主进程的
   * 待发队列，排队期不发任何 CreateRun —— 排队项因此不会落成 run、不会进时间线。
   * 真正建 run 发生在放行那一刻（运行中的任务全部结束 / 面板「立即开始」）。
   * 见 docs/design/parallel-queue-client-side.md。
   */
  queueIfBusy?: boolean;
  /** Non-empty = only these skills are exposed for this run (wire `skill:<name>` in hints). */
  skills?: string[];
  /** Non-empty = CreateRun.mcp_servers; only these MCP connectors are exposed to the agent. */
  connectors?: string[];
  /**
   * Per-run expert selection (used where the run is created — composer / automation).
   * Present (even empty) = per-run override: empty wires `expert: "none"`, non-empty
   * wires comma-joined ids (agentd renders a delegation catalog of exactly these).
   * Omitted = legacy single `expert` / global registry behavior.
   */
  experts?: string[];
  /** Per-run expert override; `none` disables; id string; omitted = hub active expert. */
  expert?: string | null;
  /** Override CreateRun.mode; default agent chat. */
  runMode?: "RUN_MODE_AGENT" | "RUN_MODE_INLINE";
  /** Image paths sent via ContextHints.media (Vision inline); not @path mentions. */
  mediaPaths?: string[];
  /** Desktop scheduled automation job id; forwarded as CreateRun.schedule_job_id. */
  scheduleJobId?: string;
  /** Fire row id in scheduled-jobs.json; used to bind CreateRun to the correct trigger. */
  scheduleFireId?: string;
}

/** Shell card actions: stop this command, or let it keep running in the background. */
export type ToolCancelMode = "kill" | "background";

/** `CancelToolRequest.mode`; the daemon rejects UNSPECIFIED, so both cases must map explicitly. */
export function toolCancelModeToProto(mode: ToolCancelMode): ToolCancelModeProto {
  return mode === "background" ? "TOOL_CANCEL_MODE_BACKGROUND" : "TOOL_CANCEL_MODE_KILL";
}

export type WebviewToHost =
  | { type: "ready"; selectedSessionRootRunId?: string; selectedSessionWorkspaceRoot?: string }
  /** Desktop: sidebar selection changed; host aligns activeSessionKey with the bound cache. */
  | { type: "selectSession"; sessionRootRunId: string | null }
  /**
   * `sessionRootRunId` is the session the composer was showing when the text was
   * written. The host creates the run against that session instead of whichever
   * one is active by the time the message arrives, so a sidebar click racing the
   * send cannot file the turn under another task.
   */
  | {
      type: "send";
      text: string;
      mode: UiMode;
      modelId: string;
      options: SendOptions;
      sessionRootRunId?: string;
      /** Composer 当前沙箱；与 main 会话状态对齐，避免仅改 UI 未落盘就 send。 */
      sandboxScope?: UiSandboxScope;
      /** Desktop: first turn from a sidebar draft — always a new session root, never a parallel branch. */
      forceNewSession?: boolean;
      /**
       * One-shot model for this turn only (the pre-send dialog's「换一个 / 用 auto 跑这次」):
       * the host resolves it locally without writing `this.modelId`, remembering the choice
       * or echoing `modelSelected`, so the picker keeps showing the user's own selection.
       */
      modelOnce?: boolean;
    }
  /** Desktop: blank draft + first turn in one host turn (sidebar「+」then send). */
  | {
      type: "beginTask";
      text: string;
      mode: UiMode;
      modelId: string;
      options: SendOptions;
      sandboxScope?: UiSandboxScope;
      /** 定时任务行里的记忆档位；与 Composer 的档位同语义（不随 SendOptions）。 */
      memoryPolicy?: UiMemoryPolicy;
    }
  | { type: "inlineEdit"; instruction: string }
  | { type: "cancelRun"; runId: string }
  /** Start a queued parallel task immediately (manual override of the concurrency limit). */
  | { type: "parallelQueueStart"; id: string }
  /** Drop a queued parallel task. */
  | { type: "parallelQueueRemove"; id: string }
  /** Rewrite a queued parallel task's prompt; only while it has not started. */
  | { type: "parallelQueueUpdate"; id: string; prompt: string }
  /** Interrupt a single tool call (CancelTool); the run continues with the next step. */
  | { type: "cancelTool"; runId: string; callId: string; mode: ToolCancelMode }
  | { type: "approve"; runId: string; callId: string; choice: ApprovalChoice; editedArgumentsJson?: string }
  /** Answer a `PlanProposed`; `editedPlan` is required (non-empty) when `choice === "edit"`. */
  | { type: "approvePlan"; runId: string; callId: string; choice: PlanChoice; editedPlan: string }
  | { type: "decideModeSwitch"; runId: string; callId: string; choice: ModeSwitchChoice }
  | { type: "decideQuestions"; runId: string; callId: string; choice: "answer" | "skip"; answer: string }
  /** Desktop: optional draft row id generated by the renderer (`sidebar-draft:*`). */
  | { type: "newSession"; draftId?: string }
  | { type: "continueFrom"; runId: string }
  | { type: "forkRun"; runId: string; worktree?: boolean }
  /** Continue a budget-limited run in place (no draft composer). */
  | { type: "resumeBudget"; runId: string; followUpText?: string; mediaPaths?: string[] }
  /**
   * Resume after stream loss or budget pause (daemon is SSOT).
   *
   * `mediaPaths` carries images attached in the pause-tail follow-up box: that box has no
   * `SendOptions` of its own, so without it a pasted screenshot died at the IPC boundary
   * (text arrived, image silently gone).
   */
  | { type: "resumeRun"; runId: string; followUpText?: string; mediaPaths?: string[] }
  | { type: "requestHistory" }
  /**
   * 懒加载历史轮次：渲染端滚到会话顶部时，请求主机回放「还没有回放」的更早 run。
   * 主机按会话链序从最新的一端成批补，滚一次补一批；没有待补的 run 时静默忽略。
   * 只有设置里开启历史懒加载时渲染端才会发送。
   */
  | { type: "loadOlderTurns" }
  /** 按需回放指定的一轮（懒加载下点击轮次导航条）：主机只为这一轮开历史流。 */
  | { type: "loadRun"; runId: string }
  /**
   * 自报「本窗口正在读哪条会话」（`null` = 回到草稿/首页）。
   *
   * 帧是广播的，但「我已经读过哪些轮次」是每个渲染端各自的账：编辑器窗口（`bootstrap: "sync"`）
   * 不做 activate 握手，主进程无从得知它也在看这条会话，它的补历史请求就只会落在主窗口那份
   * 延迟队列上 —— 被主窗口抢占后，它的那一轮永远停在「会话加载中…」。
   */
  | { type: "readerSession"; sessionRootRunId: string | null }
  /** Refresh the session tab strip (`sidebarRuns`). */
  | { type: "requestSidebarRuns" }
  /** Remove a session from the tab strip and delete its daemon records. */
  | { type: "dismissSidebarRun"; workspaceRoot: string; sessionRootRunId: string }
  /** Ask for the checkpoints of a past run (history panel); answered with `checkpoints`. */
  | { type: "requestCheckpoints"; runId: string }
  | { type: "replayRun"; runId: string }
  /** Open a sub-agent child run in a modal overlay (StreamRun replay, parent session unchanged). */
  | { type: "openSubagentRun"; runId: string }
  /** Close the sub-agent modal overlay and stop its dedicated stream. */
  | { type: "closeSubagentRun" }
  | { type: "openDiff"; toolName: string; argumentsJson: string; preview: string; callId: string }
  | { type: "openFile"; path: string; line?: number; endLine?: number; /** "file" = plain editor open, "diff" = force diff; omitted = diff-first default. */ openMode?: "diff" | "file" }
  /** Open all run file changes in the VS Code multi-diff / changes editor (`vscode.changes`). */
  | {
      type: "openRunReview";
      runId: string;
      checkpointId: string;
      paths: string[];
      /** Where the review shows up: right panel (default) or a modal dialog over the chat. */
      surface?: "panel" | "dialog";
    }
  /** Roll the workspace back to the checkpoint taken before `runId` started (RestoreCheckpoint). */
  | { type: "restoreCheckpoint"; runId: string; checkpointId: string }
  | { type: "restartDaemon" }
  /**
   * The renderer's projection cannot be trusted any more (a render crash was retried, a
   * gap was detected). The host must re-establish every mirror stream and re-push status
   * from the daemon instead of leaving the UI to spin on a stale projection.
   */
  | { type: "resyncSubagents" }
  /**
   * 渲染器请求从 `fromSeq` 重放某个 run：水位对账发现本地投影落后，或检测到序号空洞。
   * 主机从真相源补齐差额 —— 复用 `StreamRun`「先按 seq 回放、再切 live」的语义，
   * 因此 `fromSeq` 之前的帧不会被重发；渲染器侧的重复应用由 `(runId, seq)` 幂等吸收。
   */
  | { type: "requestReplay"; runId: string; fromSeq: number }
  | { type: "reconnect" }
  | { type: "setMode"; mode: UiMode }
  | { type: "setRunPolicy"; runPolicy: UiRunPolicyId }
  | { type: "setSandboxScope"; sandboxScope: UiSandboxScope }
  | { type: "setMemoryPolicy"; memoryPolicy: UiMemoryPolicy }
  | { type: "setToolSurface"; toolSurface: UiToolSurface }
  | { type: "setModel"; modelId: string }
  /** 请求级思考档位（0 = 跟随全局 `[model].reasoning_budget_tokens`）。 */
  | { type: "setModelEffort"; modelId: string; budget: number }
  /** 请求级上下文窗口（0 = 跟随 profile 配置；只允许选小）。 */
  | { type: "setModelContext"; modelId: string; tokens: number }
  /** 全局思考档位（budget tokens；对未单独设置的模型生效）。 */
  | { type: "setGlobalEffort"; budget: number }
  | { type: "openSettings" }
  | { type: "openConnectors" }
  /** Code 不托管配置：专家/技能的管理页在 Agent 窗口。 */
  | { type: "openAgentWindow" }
  /** Ask the host to show a workspace file QuickPick; answered with `filePicked`. */
  | { type: "pickFile" }
  /** Fuzzy workspace file search for the inline `@` picker; answered with `fileSearchResults`. */
  | { type: "searchFiles"; requestId: number; query: string; limit: number }
  /** Read a workspace image as a data URL; answered with `attachmentPreviewResult`. */
  | { type: "readAttachmentPreview"; requestId: number; path: string }
  /** Persist clipboard / drop files under `.laji/paste/`; answered with `savePasteResult`. */
  | {
      type: "savePaste";
      requestId: number;
      items: Array<{ name: string; mimeType: string; dataBase64: string }>;
    }
  | { type: "shareSession" }
  | { type: "showOutput" }
  | { type: "requestComposerCatalog" }
  | { type: "setWorkspaceToolDefaults"; skills?: string[]; connectors?: string[]; experts?: string[] }
  | { type: "setSessionToolSelection"; sessionKey: string; skills?: string[]; connectors?: string[]; experts?: string[] }
  /** Drop local projection and rebuild the active session from daemon run_events. */
  | { type: "reconcileSession" }
  | { type: "log"; level: "info" | "warn" | "error"; message: string }
  /** Fetch compaction archive for uncompact / audit UI. */
  | { type: "requestCompactionArchive"; compactionId: string }
  /** Read model-interactions JSONL for Session Inspector (dev diagnostic; not on event stream). */
  | {
      type: "loadModelInteractions";
      requestId: number;
      sessionRootRunId: string;
      runId: string;
    }
  /** VS Code: open a workspace file in the system browser (`env.openExternal`). */
  | { type: "openInBrowser"; path: string }
  /** VS Code: copy a workspace file path to the clipboard (absolute when resolvable). */
  | { type: "copyFilePath"; path: string }
  /** VS Code: open a plan's markdown in a read-only document (PlanCard「打开完整计划」). */
  | { type: "openPlan"; title: string; markdown: string };

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type FieldType =
  | "string"
  | "number"
  | "number?"
  | "boolean"
  | "boolean?"
  | "object"
  /** Absent or an object. The VS Code host omits `sessionView`; the desktop host always sends it. */
  | "object?"
  | "array"
  /** Absent or a JSON array. Old renderers omit `mediaPaths` on resume messages. */
  | "array?"
  | "string?"
  | "nullableString";

type Schema = Record<string, FieldType>;

export const UI_MODES: readonly UiMode[] = ["ask", "auto", "readonly", "plan", "debug"];
const UI_RUN_POLICIES: readonly UiRunPolicyId[] = [
  "standard",
  "auto",
  "readonly",
  "plan",
  "debug",
  "full",
];
/** 工具面白名单；桥（`tool-defaults-bridge`）也用它校验来自文件的值。 */
export const UI_TOOL_SURFACES: readonly UiToolSurface[] = ["auto", "chat", "code"];
const CHOICES: readonly ApprovalChoice[] = ["allow", "deny", "allowAll"];
const PLAN_CHOICES: readonly PlanChoice[] = ["approve", "reject", "edit"];
const MODE_SWITCH_CHOICES: readonly ModeSwitchChoice[] = ["approve", "reject"];
const QUESTIONS_CHOICES: readonly ("answer" | "skip")[] = ["answer", "skip"];
const TOOL_CANCEL_MODES: readonly ToolCancelMode[] = ["kill", "background"];
const PLAN_DECISIONS: readonly Exclude<PlanDecision, "pending">[] = ["approved", "edited", "rejected"];

const WEBVIEW_SCHEMAS: Record<WebviewToHost["type"], Schema> = {
  ready: { selectedSessionRootRunId: "string?", selectedSessionWorkspaceRoot: "string?" },
  selectSession: { sessionRootRunId: "nullableString" },
  send: {
    text: "string",
    mode: "string",
    modelId: "string",
    options: "object",
    sessionRootRunId: "string?",
    sandboxScope: "string?",
    modelOnce: "boolean?",
  },
  beginTask: {
    text: "string",
    mode: "string",
    modelId: "string",
    options: "object",
    sandboxScope: "string?",
    memoryPolicy: "string?",
  },
  inlineEdit: { instruction: "string" },
  cancelRun: { runId: "string" },
  parallelQueueStart: { id: "string" },
  parallelQueueRemove: { id: "string" },
  parallelQueueUpdate: { id: "string", prompt: "string" },
  cancelTool: { runId: "string", callId: "string", mode: "string" },
  approve: { runId: "string", callId: "string", choice: "string" },
  approvePlan: { runId: "string", callId: "string", choice: "string", editedPlan: "string" },
  decideModeSwitch: { runId: "string", callId: "string", choice: "string" },
  decideQuestions: { runId: "string", callId: "string", choice: "string", answer: "string" },
  newSession: { draftId: "string?" },
  continueFrom: { runId: "string" },
  forkRun: { runId: "string", worktree: "boolean?" },
  resumeBudget: { runId: "string", followUpText: "string?", mediaPaths: "array?" },
  resumeRun: { runId: "string", followUpText: "string?", mediaPaths: "array?" },
  requestHistory: {},
  loadOlderTurns: {},
  loadRun: { runId: "string" },
  readerSession: { sessionRootRunId: "string?" },
  requestSidebarRuns: {},
  dismissSidebarRun: { workspaceRoot: "string", sessionRootRunId: "string" },
  requestCheckpoints: { runId: "string" },
  replayRun: { runId: "string" },
  openSubagentRun: { runId: "string" },
  closeSubagentRun: {},
  openDiff: { toolName: "string", argumentsJson: "string", preview: "string", callId: "string" },
  openFile: { path: "string", line: "number?", endLine: "number?", openMode: "string?" },
  openRunReview: { runId: "string", checkpointId: "string", paths: "array", surface: "string?" },
  restoreCheckpoint: { runId: "string", checkpointId: "string" },
  restartDaemon: {},
  resyncSubagents: {},
  requestReplay: { runId: "string", fromSeq: "number" },
  reconnect: {},
  setMode: { mode: "string" },
  setRunPolicy: { runPolicy: "string" },
  setSandboxScope: { sandboxScope: "string" },
  setMemoryPolicy: { memoryPolicy: "string" },
  setToolSurface: { toolSurface: "string" },
  setModel: { modelId: "string" },
  setModelEffort: { modelId: "string", budget: "number" },
  setModelContext: { modelId: "string", tokens: "number" },
  setGlobalEffort: { budget: "number" },
  openSettings: {},
  openConnectors: {},
  openAgentWindow: {},
  pickFile: {},
  searchFiles: { requestId: "number", query: "string", limit: "number" },
  readAttachmentPreview: { requestId: "number", path: "string" },
  savePaste: { requestId: "number", items: "array" },
  shareSession: {},
  showOutput: {},
  requestComposerCatalog: {},
  setWorkspaceToolDefaults: {},
  setSessionToolSelection: { sessionKey: "string" },
  reconcileSession: {},
  log: { level: "string", message: "string" },
  requestCompactionArchive: { compactionId: "string" },
  loadModelInteractions: { requestId: "number", sessionRootRunId: "string", runId: "string" },
  openInBrowser: { path: "string" },
  copyFilePath: { path: "string" },
  openPlan: { title: "string", markdown: "string" },
};

const HOST_SCHEMAS: Record<HostToWebview["type"], Schema> = {
  init: {
    config: "object",
    connection: "object",
    conversation: "object",
    crossAttention: "array?",
    parentRunId: "nullableString",
    mode: "string",
    runPolicy: "string?",
    sandboxScope: "string?",
    memoryPolicy: "string?",
    toolSurface: "string?",
    modelId: "string",
    editor: "object",
    resetSession: "boolean?",
    forceSessionReset: "boolean?",
    bootSession: "boolean?",
    sessionView: "object?",
  },
  locale: { locale: "string" },
  config: { config: "object" },
  connection: { connection: "object" },
  editorContext: { editor: "object" },
  snapshot: {
    conversation: "object",
    crossAttention: "array?",
    parentRunId: "nullableString",
    resetSession: "boolean?",
    forceSessionReset: "boolean?",
    sessionView: "object?",
  },
  runCreated: { run: "object" },
  parallelQueued: { items: "array" },
  runEvent: { runId: "string", event: "object" },
  runEventBatch: { runId: "string", events: "array" },
  projectionCheck: { seqs: "array" },
  historyDeferred: { runIds: "array" },
  streamEnded: { runId: "string", error: "nullableString" },
  runPrepareReplay: { runId: "string", status: "string" },
  approvalDecided: { runId: "string", callId: "string", decision: "string", source: "string" },
  planDecided: { runId: "string", callId: "string", decision: "string" },
  modeSwitchDecided: { runId: "string", callId: "string", decision: "string" },
  questionsDecided: { runId: "string", callId: "string", decision: "string", answer: "nullableString" },
  modeChanged: { mode: "string" },
  runPolicyChanged: { runPolicy: "string" },
  sandboxScopeChanged: { sandboxScope: "string" },
  memoryPolicyChanged: { memoryPolicy: "string" },
  toolSurfaceChanged: { toolSurface: "string" },
  session: { parentRunId: "nullableString" },
  modelSelected: { modelId: "string" },
  history: { runs: "array" },
  sidebarRuns: { runs: "array", error: "nullableString" },
  checkpoints: { runId: "string", checkpoints: "array", error: "nullableString" },
  notice: { level: "string", message: "string" },
  sending: { active: "boolean" },
  shareLink: { url: "nullableString", error: "nullableString" },
  filePicked: { path: "nullableString" },
  fileSearchResults: { requestId: "number", paths: "array", error: "nullableString" },
  attachmentPreviewResult: { requestId: "number", dataUrl: "nullableString", error: "nullableString" },
  savePasteResult: { requestId: "number", paths: "array", error: "nullableString" },
  modelInteractionsResult: {
    requestId: "number",
    available: "boolean",
    path: "nullableString",
    records: "array",
    error: "nullableString",
  },
  composerCatalog: { skills: "array", connectors: "array", experts: "array", enabledExpertIds: "array", error: "nullableString" },
  toolSelection: {
    sessionKey: "string",
    skills: "array",
    connectors: "array",
    experts: "array",
    workspaceSkills: "array",
    workspaceConnectors: "array",
    workspaceExperts: "array",
  },
  compactionArchive: { compactionId: "string", archive: "object", error: "nullableString" },
  subagentMirrorHealth: { runId: "string", desynced: "boolean" },
  streamState: { runId: "string", state: "nullableString", attempt: "number?", max: "number?" },
  subagentDetail: { open: "boolean", runId: "string", conversation: "object", error: "nullableString" },
  subagentDetailEvents: { runId: "string", events: "array" },
  timelineRunPage: {
    runId: "string",
    pageIndex: "number",
    totalPages: "number",
    items: "array",
    omittedMiddle: "boolean",
  },
  focusRun: { runId: "string" },
  setFloatToolRail: { visible: "boolean" },
  toggleFloatToolRail: {},
};

function isSendOptions(v: unknown): v is SendOptions {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as SendOptions).attachActiveFile === "boolean" &&
    typeof (v as SendOptions).attachSelection === "boolean"
  );
}

function matches(value: unknown, t: FieldType): boolean {
  switch (t) {
    case "string":
      return typeof value === "string";
    case "string?":
      return value === undefined || typeof value === "string";
    case "nullableString":
      return value === null || typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "number?":
      return value === undefined || (typeof value === "number" && Number.isFinite(value));
    case "boolean":
      return typeof value === "boolean";
    case "boolean?":
      return value === undefined || typeof value === "boolean";
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "object?":
      return value === undefined || (value !== null && typeof value === "object" && !Array.isArray(value));
    case "array":
      return Array.isArray(value);
    case "array?":
      return value === undefined || Array.isArray(value);
  }
}

/** Every entry a string — `array` alone would wave a nested object straight into `mediaPaths`. */
function isStringList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

function validate<T extends { type: string }>(raw: unknown, schemas: Record<string, Schema>): T | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const type = obj["type"];
  if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(schemas, type)) return null;
  const schema = schemas[type];
  if (!schema) return null;
  for (const [field, t] of Object.entries(schema)) {
    if (!matches(obj[field], t)) return null;
  }
  return obj as unknown as T;
}

export function decodeWebviewMessage(raw: unknown): WebviewToHost | null {
  const msg = validate<WebviewToHost>(raw, WEBVIEW_SCHEMAS);
  if (!msg) return null;
  if ((msg.type === "send" || msg.type === "setMode") && !UI_MODES.includes(msg.mode)) return null;
  if (msg.type === "setRunPolicy" && !UI_RUN_POLICIES.includes(msg.runPolicy)) return null;
  if (msg.type === "setSandboxScope" && !UI_SANDBOX_SCOPES.includes(msg.sandboxScope)) return null;
  if (msg.type === "setMemoryPolicy" && !UI_MEMORY_POLICIES.includes(msg.memoryPolicy)) return null;
  if (msg.type === "setToolSurface" && !UI_TOOL_SURFACES.includes(msg.toolSurface)) return null;
  if (msg.type === "approve" && !CHOICES.includes(msg.choice)) return null;
  if (msg.type === "cancelTool" && !TOOL_CANCEL_MODES.includes(msg.mode)) return null;
  if (msg.type === "approvePlan") {
    if (!PLAN_CHOICES.includes(msg.choice)) return null;
    if (msg.choice === "edit" && msg.editedPlan.trim() === "") return null;
  }
  if (msg.type === "decideModeSwitch" && !MODE_SWITCH_CHOICES.includes(msg.choice)) return null;
  if (msg.type === "decideQuestions") {
    if (!QUESTIONS_CHOICES.includes(msg.choice)) return null;
    if (msg.choice === "answer" && msg.answer.trim() === "") return null;
  }
  if (msg.type === "send" && msg.sandboxScope !== undefined && !UI_SANDBOX_SCOPES.includes(msg.sandboxScope)) {
    return null;
  }
  if (msg.type === "beginTask" && msg.sandboxScope !== undefined && !UI_SANDBOX_SCOPES.includes(msg.sandboxScope)) {
    return null;
  }
  if (msg.type === "beginTask" && msg.memoryPolicy !== undefined && !UI_MEMORY_POLICIES.includes(msg.memoryPolicy)) {
    return null;
  }
  if (msg.type === "send") {
    if (!isSendOptions(msg.options)) return null;
    const hasTools =
      (msg.options.skills?.length ?? 0) > 0 || (msg.options.connectors?.length ?? 0) > 0;
    const hasMedia = (msg.options.mediaPaths?.length ?? 0) > 0;
    const hasAttachFlag = msg.options.attachActiveFile === true || msg.options.attachSelection === true;
    if (msg.text.trim() === "" && !hasTools && !hasMedia && !hasAttachFlag) return null;
  }
  if ((msg.type === "resumeRun" || msg.type === "resumeBudget") && !isStringList(msg.mediaPaths)) return null;
  if (msg.type === "inlineEdit" && msg.instruction.trim() === "") return null;
  if (msg.type === "openFile") {
    if (msg.line !== undefined && (!Number.isFinite(msg.line) || msg.line < 1)) return null;
    if (msg.endLine !== undefined && (!Number.isFinite(msg.endLine) || msg.endLine < 1)) return null;
    if (msg.openMode !== undefined && msg.openMode !== "diff" && msg.openMode !== "file") return null;
  }
  if (msg.type === "openRunReview") {
    if (msg.runId.trim() === "" || msg.checkpointId.trim() === "") return null;
    if (!msg.paths.every((p) => typeof p === "string" && p.trim() !== "")) return null;
    if (msg.surface !== undefined && msg.surface !== "panel" && msg.surface !== "dialog") return null;
  }
  return msg;
}

export function decodeHostMessage(raw: unknown): HostToWebview | null {
  const msg = validate<HostToWebview>(raw, HOST_SCHEMAS);
  if (!msg) return null;
  if (msg.type === "init" && !UI_MODES.includes(msg.mode)) return null;
  if (msg.type === "approvalDecided" && msg.decision !== "allowed" && msg.decision !== "denied") return null;
  if (msg.type === "planDecided" && !PLAN_DECISIONS.includes(msg.decision)) return null;
  if (msg.type === "modeChanged" && !UI_MODES.includes(msg.mode)) return null;
  if (msg.type === "runPolicyChanged" && !UI_RUN_POLICIES.includes(msg.runPolicy)) return null;
  if (msg.type === "sandboxScopeChanged" && !UI_SANDBOX_SCOPES.includes(msg.sandboxScope)) return null;
  if (msg.type === "memoryPolicyChanged" && !UI_MEMORY_POLICIES.includes(msg.memoryPolicy)) return null;
  if (msg.type === "init" && msg.runPolicy !== undefined && !UI_RUN_POLICIES.includes(msg.runPolicy)) {
    return null;
  }
  if (msg.type === "init" && msg.sandboxScope !== undefined && !UI_SANDBOX_SCOPES.includes(msg.sandboxScope)) {
    return null;
  }
  if (msg.type === "init" && msg.memoryPolicy !== undefined && !UI_MEMORY_POLICIES.includes(msg.memoryPolicy)) {
    return null;
  }
  if (msg.type === "toolSurfaceChanged" && !UI_TOOL_SURFACES.includes(msg.toolSurface)) return null;
  if (msg.type === "init" && msg.toolSurface !== undefined && !UI_TOOL_SURFACES.includes(msg.toolSurface)) return null;
  return msg;
}

/** Messages are posted as structured-clone objects; encoding exists so tests can round-trip through JSON. */
export function encodeMessage(msg: HostToWebview | WebviewToHost): string {
  return JSON.stringify(msg);
}

export function parseEncoded(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
