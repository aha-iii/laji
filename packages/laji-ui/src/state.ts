// Webview chat state: pure projection of host messages (Codex truth on host side).
// Snapshots replace the timeline unless explicit empty/active-run guards apply.

import type { HostToWebview, ParallelQueueItem } from "@laji/client-core/shared/messages";
import { IPC_SNAPSHOT_MAX_ITEMS_PER_RUN } from "@laji/client-core/shared/messages";
import {
  runPolicyFromUiMode,
  sandboxScopeFromRunPolicy,
  uiModeFromRunPolicy,
  type UiMemoryPolicy,
  type UiRunPolicyId,
  type UiSandboxScope,
} from "@laji/client-core/shared/run-policy";
import type {
  CheckpointEntry,
  CompactionArchivePayload,
  ConnectionState,
  ConversationState,
  EditorContext,
  HistoryRun,
  PanelConfig,
  RunItem,
  RunView,
  UiMode,
  UiToolSurface,
} from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import {
  bootstrapFromUntrustedCache,
  conversationSameSession,
  normalizeConversationState,
  reduceConversation,
} from "@laji/client-core/shared/reducer";

export interface PickedFile {
  id: number;
  path: string;
}

export interface CheckpointsView {
  entries: CheckpointEntry[];
  error: string | null;
}

export interface Notice {
  level: "info" | "error";
  message: string;
}

export interface SubagentDetailView {
  open: boolean;
  runId: string;
  conversation: ConversationState;
  error: string | null;
}

export interface CompactionArchiveState {
  open: boolean;
  loading: boolean;
  compactionId: string | null;
  archive: CompactionArchivePayload | null;
  error: string | null;
}

export interface AppState {
  config: PanelConfig | null;
  connection: ConnectionState | null;
  conversation: ConversationState;
  parentRunId: string | null;
  mode: UiMode;
  runPolicy: UiRunPolicyId;
  sandboxScope: UiSandboxScope;
  /** Composer 记忆档位（读×写组合）；daemon proto 落地前仅会话层生效。 */
  memoryPolicy: UiMemoryPolicy;
  toolSurface: UiToolSurface;
  modelId: string;
  editor: EditorContext;
  history: HistoryRun[];
  historyOpen: boolean;
  checkpoints: Record<string, CheckpointsView | null>;
  sending: boolean;
  picking: boolean;
  pickedFile: PickedFile | null;
  subagentDetail: SubagentDetailView;
  compactionArchive: CompactionArchiveState;
  /** Middle item pages keyed by run id, then page index (filled after trimmed snapshots). */
  runItemPageBuffers: Record<string, Record<number, RunItem[]>>;
  /**
   * Head+tail item list from the last trimmed snapshot, keyed by run id.
   * Page merges rebuild from this list. Re-slicing the already expanded timeline
   * treats earlier pages as the tail and duplicates them on every subsequent page.
   */
  runItemSnapshotBases: Record<string, RunItem[]>;
  /** Host-requested scroll target in the main timeline. */
  focusRunId: string | null;
  /** Parallel tasks queued in main (concurrency cap reached), for the active session. */
  parallelQueue: ParallelQueueItem[];
  /**
   * Turns the host seeded but has deliberately not requested yet (lazy history).
   *
   * Every arrival check is "is this run deferred?" — see `history-arrival.ts`. Treating a deferred
   * turn as history on its way kept the opening hold pinned until its safety ceiling.
   */
  historyDeferredRunIds: ReadonlySet<string>;
}

const EMPTY_DEFERRED_RUN_IDS: ReadonlySet<string> = new Set<string>();

export const initialState: AppState = {
  config: null,
  connection: null,
  conversation: EMPTY_CONVERSATION,
  parentRunId: null,
  mode: "auto",
  runPolicy: "auto",
  sandboxScope: "workspace",
  memoryPolicy: "inherit",
  toolSurface: "auto",
  modelId: "",
  editor: { path: null, languageId: "", selection: null },
  history: [],
  historyOpen: false,
  checkpoints: {},
  sending: false,
  picking: false,
  pickedFile: null,
  subagentDetail: { open: false, runId: "", conversation: EMPTY_CONVERSATION, error: null },
  compactionArchive: { open: false, loading: false, compactionId: null, archive: null, error: null },
  runItemPageBuffers: {},
  runItemSnapshotBases: {},
  focusRunId: null,
  parallelQueue: [],
  historyDeferredRunIds: EMPTY_DEFERRED_RUN_IDS,
};

export type AppAction =
  | { type: "host"; msg: HostToWebview }
  | { type: "setMode"; mode: UiMode }
  | { type: "setRunPolicy"; runPolicy: UiRunPolicyId }
  | { type: "setSandboxScope"; sandboxScope: UiSandboxScope }
  | { type: "setMemoryPolicy"; memoryPolicy: UiMemoryPolicy }
  | { type: "setToolSurface"; toolSurface: UiToolSurface }
  | { type: "setModel"; modelId: string }
  | { type: "toggleHistory"; open?: boolean }
  | { type: "pickStarted" }
  | { type: "openSubagentDetail"; runId: string }
  | { type: "closeSubagentDetail" }
  | { type: "compactionArchiveRequested"; compactionId: string }
  | { type: "compactionArchiveClosed" }
  | { type: "checkpointsRequested"; runId: string }
  | { type: "checkpointsCollapsed"; runId: string };

let pickSeq = 0;

/**
 * Drop ids that no longer describe a *deferred* turn: the run must still exist and still have no
 * rows. Any frame may re-seed the session, and a stale id would otherwise keep marking an already
 * loaded turn as "not requested yet".
 */
function pruneDeferredRunIds(
  prev: ReadonlySet<string>,
  conversation: ConversationState,
): ReadonlySet<string> {
  if (prev.size === 0) return prev;
  const next = new Set<string>();
  for (const run of normalizeConversationState(conversation).runs) {
    if (prev.has(run.runId) && run.lastSeq === 0 && run.items.length === 0) next.add(run.runId);
  }
  return next.size === prev.size ? prev : next;
}

function hasActiveRun(conversation: ConversationState): boolean {
  return normalizeConversationState(conversation).runs.some((r) => !isTerminalStatus(r.status));
}

/**
 * Host snapshot/init adoption.
 *
 * `opts.trusted` marks a host that ships an atomic session frame (desktop: `sessionView`
 * describes this exact `conversation`). Such a frame is adopted verbatim — except for the
 * session it is *already showing*.
 *
 * Untrusted hosts (VS Code extension) keep the defensive path: a stray empty snapshot during
 * a live run is ignored unless the host explicitly asked for a reset.
 */
function adoptHostConversation(
  state: AppState,
  incoming: ConversationState,
  incomingParent: string | null,
  resetSession?: boolean,
  opts?: { forceSessionReset?: boolean; trusted?: boolean; sessionRootRunId?: string | null },
): Pick<AppState, "conversation" | "parentRunId"> {
  const next = normalizeConversationState(incoming);
  const prev = normalizeConversationState(state.conversation);
  if (opts?.trusted === true) {
    // The host's `ready` frame is truth about *structure* — which turns exist, their status, the
    // parent chain — but it deliberately carries no items; those arrive from `run_events`. Adopting
    // it verbatim blanks whatever is already on screen (usually painted from the disk cache) and
    // then re-grows it event by event, which is exactly what "opening a finished session renders it
    // again" looks like. For the same session, keep the rendered bodies and let the skeleton own
    // identity and state.
    //
    // "Same session" must be decided by identity first. A frame that merely *starts* a session is
    // `loading` with an empty `conversation`: it names the session only through `sessionView.
    // sessionRootRunId`. Judging it by row overlap — the only signal the content carries — is
    // always false for such a frame, so the previous timeline was thrown away and the pane sat
    // empty until the replay landed (and stayed empty for good when that replay was superseded or
    // failed). That is the "timeline suddenly disappears" report.
    if (prev.runs.length === 0) return { conversation: next, parentRunId: incomingParent };
    const incomingRoot = opts.sessionRootRunId ?? null;
    const sameSession =
      (incomingRoot !== null && prev.runs.some((r) => r.runId === incomingRoot)) ||
      conversationSameSession(prev.runs, next.runs, incomingParent);
    if (!sameSession) return { conversation: next, parentRunId: incomingParent };
    return {
      conversation: next.runs.length === 0 ? prev : mergeReadySkeleton(next, prev),
      parentRunId: incomingParent ?? state.parentRunId,
    };
  }
  if (prev.runs.length > 0 && next.runs.length === 0) {
    if (opts?.forceSessionReset !== true) {
      return { conversation: prev, parentRunId: state.parentRunId ?? incomingParent };
    }
  }
  if (prev.runs.length > 0 && next.runs.length > 0) {
    const sameSession = conversationSameSession(prev.runs, next.runs, incomingParent);
    if (!sameSession) {
      return { conversation: next, parentRunId: incomingParent };
    }
    if (resetSession && hasActiveRun(prev) && opts?.forceSessionReset !== true) {
      return { conversation: prev, parentRunId: state.parentRunId ?? incomingParent };
    }
    const conversation = bootstrapFromUntrustedCache(next, prev);
    return { conversation, parentRunId: incomingParent ?? state.parentRunId };
  }
  void resetSession;
  return { conversation: next, parentRunId: incomingParent };
}

/**
 * Keep the rows already on screen when the authoritative skeleton arrives.
 *
 * `bootstrapFromUntrustedCache` already merges item bodies by watermark; what this adds is which
 * side wins for run identity. The skeleton does: a cached row can describe a turn the daemon has
 * since re-classified (finished vs running, `replay` vs live), and every derivation on screen —
 * composer gating, turn navigation, activity rows — must follow the daemon, not the cache.
 */
function mergeReadySkeleton(
  skeleton: ConversationState,
  rendered: ConversationState,
): ConversationState {
  const merged = bootstrapFromUntrustedCache(skeleton, rendered);
  const truthById = new Map(skeleton.runs.map((r) => [r.runId, r] as const));
  return normalizeConversationState({
    runs: merged.runs.map((row) => {
      const truth = truthById.get(row.runId);
      if (!truth) return row;
      return {
        ...row,
        prompt: truth.prompt,
        parentRunId: truth.parentRunId,
        mode: truth.mode,
        modelId: truth.modelId,
        status: truth.status,
        replay: truth.replay,
      };
    }),
  });
}

function overlayRunRichness(conversation: ConversationState, runId: string): number {
  const runs = normalizeConversationState(conversation).runs;
  const run = runs.find((r) => r.runId === runId) ?? (runs.length === 1 ? runs[0] : undefined);
  return run?.items.length ?? 0;
}

/** Resolve the child run shown in the sub-agent modal (single-run overlay). */
export function resolveOverlayRun(detail: SubagentDetailView): RunView | null {
  if (!detail.open) return null;
  const runs = normalizeConversationState(detail.conversation).runs;
  if (runs.length === 0) return null;
  const exact = runs.find((r) => r.runId === detail.runId);
  if (exact) return exact;
  if (runs.length === 1) return runs[0] ?? null;
  return runs.find((r) => r.parentRunId !== null) ?? runs[0] ?? null;
}

function mergeSubagentDetail(prev: SubagentDetailView, msg: Extract<HostToWebview, { type: "subagentDetail" }>): SubagentDetailView {
  if (!msg.open) {
    return { open: false, runId: "", conversation: EMPTY_CONVERSATION, error: msg.error };
  }
  const incoming = normalizeConversationState(msg.conversation);
  if (incoming.runs.length === 0 && prev.open && prev.runId === msg.runId) {
    return { open: true, runId: msg.runId, conversation: prev.conversation, error: msg.error };
  }

  const prevRun = prev.open ? resolveOverlayRun({ ...prev, runId: msg.runId }) : null;
  const nextRun = resolveOverlayRun({ open: true, runId: msg.runId, conversation: incoming, error: null });
  let conversation = incoming;

  if (prev.open && prev.runId === msg.runId && prevRun && nextRun && prevRun.runId === nextRun.runId) {
    const prevRich = overlayRunRichness(prev.conversation, msg.runId);
    const nextRich = overlayRunRichness(incoming, msg.runId);
    const prevLive = !isTerminalStatus(prevRun.status);
    const nextTerminal = isTerminalStatus(nextRun.status);

    if (nextTerminal && prevLive) {
      // 终态收口：内容更全的一侧胜出（这里丢内容才是坏结果），再把终态字段显式钉回去，
      // 免得只靠快照里可能缺失的 status 收口。
      conversation =
        nextRich >= prevRich
          ? bootstrapFromUntrustedCache(prev.conversation, incoming)
          : bootstrapFromUntrustedCache(incoming, prev.conversation);
      const runs = normalizeConversationState(conversation).runs.map((r) =>
        r.runId === nextRun.runId
          ? {
              ...r,
              status: nextRun.status,
              endedAtMs: nextRun.endedAtMs ?? r.endedAtMs,
              replay: nextRun.replay,
            }
          : r,
      );
      conversation = { runs };
    } else if (prevLive && nextRich < prevRich) {
      // 进行中而快照反而更空：这是空洞，不是新内容，保留已渲染的行。
      conversation = prev.conversation;
    } else if (prevRich > 0 || nextRich > 0) {
      // ⚠️ 参数顺序：`bootstrapFromUntrustedCache(skeleton, cached)` 是**第 2 参胜出**
      // （cached.lastSeq > 0 就用它的 items/lastSeq/status 覆盖第 1 参）。incoming 是宿主
      // 权威的进行中快照，必须放在第 2 参。反过来（incoming 当 skeleton、prev 当 cached）
      // 会让上一帧把新帧整块抹掉 —— 弹层于是永久冻结在打开后的第一帧，每次推送都被抹回旧
      // 内容，只有关掉重开（prev 被 `closeSubagentDetail` 重置为 EMPTY）才会刷新。
      conversation = bootstrapFromUntrustedCache(prev.conversation, incoming);
    }
  }

  if (
    prev.open &&
    prev.runId === msg.runId &&
    prev.conversation === conversation &&
    prev.error === msg.error
  ) {
    return prev;
  }
  return { open: true, runId: msg.runId, conversation, error: msg.error };
}
/**
 * 弹层增量帧：把这一批事件并进当前打开的子 run。
 *
 * 弹层和主时间线一样是「第二条时间线」，每帧推整份快照的成本是 O(行数)/帧，所以流式进度只吃
 * 增量；整份快照退化成关键帧（打开 / 终态 / 周期性自愈）。两类帧必须能安全共存：
 * - 不是当前打开的那条 run（用户又点开了别的子任务）→ 整帧丢弃；
 * - 关键帧还没到（弹层会话里还没这条 run）→ 丢弃，等快照补，不凭空造半条时间线；
 * - 重投（宿主按 `lastSeq` 续订，批次尾巴会再来一遍）→ 按水位跳过，否则流式正文会加倍。
 */
function mergeSubagentDetailEvents(
  prev: SubagentDetailView,
  msg: Extract<HostToWebview, { type: "subagentDetailEvents" }>,
): SubagentDetailView {
  if (!prev.open || prev.runId !== msg.runId) return prev;
  const opened = resolveOverlayRun(prev);
  if (!opened) return prev;
  const runId = opened.runId;
  let conversation = prev.conversation;
  let lastSeq = opened.lastSeq;
  let applied = 0;
  for (const event of msg.events) {
    if (event.seq > 0 && event.seq <= lastSeq) continue;
    conversation = reduceConversation(conversation, { type: "runEvent", runId, event });
    if (event.seq > lastSeq) lastSeq = event.seq;
    applied += 1;
  }
  if (applied === 0) return prev;
  return { ...prev, conversation, error: prev.error };
}

/** Bases for runs still at snapshot size. An already expanded list keeps its previous base. */
function nextSnapshotBases(
  conversation: ConversationState,
  prev: Record<string, RunItem[]>,
): Record<string, RunItem[]> {
  const out: Record<string, RunItem[]> = {};
  for (const run of normalizeConversationState(conversation).runs) {
    const previous = prev[run.runId];
    if (run.items.length > 0 && run.items.length <= IPC_SNAPSHOT_MAX_ITEMS_PER_RUN) {
      out[run.runId] = run.items;
    } else if (previous) {
      out[run.runId] = previous;
    }
  }
  return out;
}

/** Prefer the live copy of a snapshot item (same id, newer text) over the frozen base. */
function freshenItems(base: RunItem[], current: RunItem[]): RunItem[] {
  if (current.length === 0) return base;
  const byId = new Map(current.map((item) => [item.id, item]));
  return base.map((item) => byId.get(item.id) ?? item);
}

function mergeTimelineRunPage(
  state: AppState,
  msg: Extract<HostToWebview, { type: "timelineRunPage" }>,
): AppState {
  const conv = normalizeConversationState(state.conversation);
  const runIdx = conv.runs.findIndex((r) => r.runId === msg.runId);
  if (runIdx < 0) return state;

  const runBuf = { ...(state.runItemPageBuffers[msg.runId] ?? {}), [msg.pageIndex]: msg.items };
  const runItemPageBuffers = { ...state.runItemPageBuffers, [msg.runId]: runBuf };
  const run = conv.runs[runIdx]!;
  const stored = state.runItemSnapshotBases[msg.runId];
  const base =
    stored ?? (run.items.length <= IPC_SNAPSHOT_MAX_ITEMS_PER_RUN ? run.items : null);
  // No trimmed base: recording the page is enough. Slicing an expanded list duplicates middles.
  if (!base) {
    return { ...state, runItemPageBuffers };
  }

  const headCount = Math.floor(IPC_SNAPSHOT_MAX_ITEMS_PER_RUN / 2);
  const middle = Array.from({ length: msg.totalPages }, (_, i) => runBuf[i] ?? []).flat();
  const known = new Set<string>();
  for (const item of base) known.add(item.id);
  for (const item of middle) known.add(item.id);
  const liveSuffix = run.items.filter((item) => !known.has(item.id));
  const runs = conv.runs.slice();
  runs[runIdx] = {
    ...run,
    items: [
      ...freshenItems(base.slice(0, headCount), run.items),
      ...middle,
      ...freshenItems(base.slice(headCount), run.items),
      ...liveSuffix,
    ],
  };

  return {
    ...state,
    conversation: { runs },
    runItemPageBuffers,
  };
}

/**
 * `itemsOmitted` 的兜底：主机声明「这些轮的行我这次没发」，那把渲染端手里的那份放回去。
 *
 * 主机的记账已经能保证不丢行，这一层不靠推定：一帧里漏一行就是一轮空着，而这正是
 * `bootstrapFromUntrustedCache` 那个 bug 类（“看着已加载，所以回放被跳过”）。
 */
function keepOmittedItems(
  next: ConversationState,
  prev: ConversationState,
  omitted: readonly string[] | undefined,
): ConversationState {
  if (!omitted || omitted.length === 0) return next;
  const ids = new Set(omitted);
  const prevById = new Map(normalizeConversationState(prev).runs.map((r) => [r.runId, r]));
  let touched = false;
  const runs = normalizeConversationState(next).runs.map((run) => {
    if (!ids.has(run.runId) || run.items.length > 0) return run;
    const before = prevById.get(run.runId);
    if (!before || before.items.length === 0) return run;
    touched = true;
    return { ...run, items: before.items };
  });
  return touched ? { runs } : next;
}

function applyHost(state: AppState, msg: HostToWebview): AppState {
  switch (msg.type) {
    case "init": {
      const adopted = adoptHostConversation(state, msg.conversation, msg.parentRunId, msg.resetSession, {
        forceSessionReset: msg.forceSessionReset,
        trusted: msg.sessionView !== undefined,
        sessionRootRunId: msg.sessionView?.sessionRootRunId ?? null,
      });
      return {
        ...state,
        config: msg.config,
        connection: msg.connection,
        editor: msg.editor,
        mode: msg.mode,
        runPolicy: msg.runPolicy ?? runPolicyFromUiMode(msg.mode),
        sandboxScope:
          msg.sandboxScope ??
          sandboxScopeFromRunPolicy(msg.runPolicy ?? runPolicyFromUiMode(msg.mode)),
        toolSurface: msg.toolSurface ?? "auto",
        modelId: msg.modelId,
        ...adopted,
        runItemPageBuffers: {},
        runItemSnapshotBases: nextSnapshotBases(adopted.conversation, state.runItemSnapshotBases),
        focusRunId: null,
        historyDeferredRunIds: pruneDeferredRunIds(state.historyDeferredRunIds, adopted.conversation),
      };
    }
    case "snapshot": {
      const adopted = adoptHostConversation(state, msg.conversation, msg.parentRunId, msg.resetSession, {
        forceSessionReset: msg.forceSessionReset,
        trusted: msg.sessionView !== undefined,
        sessionRootRunId: msg.sessionView?.sessionRootRunId ?? null,
      });
      const conversation = keepOmittedItems(adopted.conversation, state.conversation, msg.itemsOmitted);
      return {
        ...state,
        ...adopted,
        conversation,
        runItemPageBuffers: {},
        runItemSnapshotBases: nextSnapshotBases(conversation, state.runItemSnapshotBases),
        historyDeferredRunIds: pruneDeferredRunIds(state.historyDeferredRunIds, conversation),
      };
    }
    case "config":
      return { ...state, config: msg.config };
    case "connection":
      return { ...state, connection: msg.connection };
    case "editorContext":
      return { ...state, editor: msg.editor };
    case "runCreated":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "runCreated",
          run: msg.run,
          status: msg.status,
        }),
      };
    case "parallelQueued":
      return { ...state, parallelQueue: msg.items };
    /**
     * Authoritative list, not a delta: the host owns which turns are deferred, and it re-sends on
     * every change (a lazy load shrinks the list).
     */
    case "historyDeferred":
      return { ...state, historyDeferredRunIds: new Set(msg.runIds) };
    case "runEvent":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "runEvent",
          runId: msg.runId,
          event: msg.event,
        }),
      };
    case "runEventBatch": {
      // Fold the whole batch in one pass — one state change, one React commit.
      // Consecutive streaming deltas are merged first: appendDelta copies the growing answer
      // string on every event, so a 128-event batch of small deltas would rebuild it 128 times.
      //
      // 合并必须保持「等价于逐条 runEvent」这条契约（见 `runEventBatch` 的 proto 注释）。两条硬约束：
      // 1. 合并后的帧带的是**最后一条**的 seq，且批内已滞后的帧直接跳过：否则会话水位停在批首，
      //    `seq <= lastSeq` 这道唯一幂等闸门就再也拦不住后续重放/重投。
      // 2. 水位及以下的增量**不得**并入文本。它们本身是重投，而合并后只剩一个 seq，
      //    逐条接收时会被闸门丢掉、合并后却会被原样拼进正文——表现就是「每块文本加倍」。
      let conversation = state.conversation;
      let watermark =
        normalizeConversationState(conversation).runs.find((run) => run.runId === msg.runId)?.lastSeq ?? 0;
      const alreadyApplied = (seq: number): boolean => seq !== 0 && seq <= watermark;
      let i = 0;
      while (i < msg.events.length) {
        const event = msg.events[i];
        if (!event || alreadyApplied(event.seq)) {
          i += 1;
          continue;
        }
        if ((event.kind === "delta" || event.kind === "reasoning") && event.text !== "") {
          let text = event.text;
          let seq = event.seq;
          let j = i + 1;
          while (j < msg.events.length) {
            const next = msg.events[j];
            if (!next || next.kind !== event.kind || next.text === "") break;
            // 同一 run 的 `event_seq` 严格递增：不增即重投，跳过（不并入 text）。
            if (alreadyApplied(next.seq) || (next.seq !== 0 && next.seq <= seq)) {
              j += 1;
              continue;
            }
            text += next.text;
            if (next.seq > seq) seq = next.seq;
            j += 1;
          }
          conversation = reduceConversation(conversation, {
            type: "runEvent",
            runId: msg.runId,
            event: { ...event, text, seq },
          });
          watermark = Math.max(watermark, seq);
          i = j;
          continue;
        }
        conversation = reduceConversation(conversation, {
          type: "runEvent",
          runId: msg.runId,
          event,
        });
        watermark = Math.max(watermark, event.seq);
        i += 1;
      }
      return { ...state, conversation };
    }
    case "projectionCheck":
      // 水位对账是**副作用**，不是投影的一部分：主机下发的权威水位不进 UI state，
      // 比对与补差由会话 hook 处理（`planReplayRequests` → `requestReplay`）。
      // 这里显式消费掉，既保持 switch 穷尽，也避免后人误以为它是可渲染状态。
      return state;
    case "streamEnded":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "streamEnded",
          runId: msg.runId,
          error: msg.error,
        }),
      };
    case "streamState":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "streamState",
          runId: msg.runId,
          state: msg.state,
          attempt: msg.attempt,
          max: msg.max,
        }),
      };
    case "subagentMirrorHealth":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "subagentMirrorHealth",
          runId: msg.runId,
          desynced: msg.desynced,
        }),
      };
    case "runPrepareReplay":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "runPrepareReplay",
          runId: msg.runId,
          status: msg.status,
        }),
        runItemPageBuffers: {},
        runItemSnapshotBases: nextSnapshotBases(
          reduceConversation(state.conversation, {
            type: "runPrepareReplay",
            runId: msg.runId,
            status: msg.status,
          }),
          state.runItemSnapshotBases,
        ),
      };
    case "approvalDecided":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "approvalDecided",
          runId: msg.runId,
          callId: msg.callId,
          decision: msg.decision,
          source: msg.source,
        }),
      };
    case "planDecided":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "planDecided",
          runId: msg.runId,
          callId: msg.callId,
          decision: msg.decision,
        }),
      };
    case "modeSwitchDecided":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "modeSwitchDecided",
          runId: msg.runId,
          callId: msg.callId,
          decision: msg.decision,
        }),
      };
    case "questionsDecided":
      return {
        ...state,
        conversation: reduceConversation(state.conversation, {
          type: "questionsDecided",
          runId: msg.runId,
          callId: msg.callId,
          decision: msg.decision,
          answer: msg.answer,
        }),
      };
    case "modeChanged":
      return { ...state, mode: msg.mode };
    case "runPolicyChanged":
      return {
        ...state,
        runPolicy: msg.runPolicy,
        mode: uiModeFromRunPolicy(msg.runPolicy),
        sandboxScope: sandboxScopeFromRunPolicy(msg.runPolicy),
      };
    case "sandboxScopeChanged":
      return { ...state, sandboxScope: msg.sandboxScope };
    case "memoryPolicyChanged":
      return { ...state, memoryPolicy: msg.memoryPolicy };
    case "toolSurfaceChanged":
      return { ...state, toolSurface: msg.toolSurface };
    case "session":
      return { ...state, parentRunId: msg.parentRunId };
    case "modelSelected":
      return { ...state, modelId: msg.modelId };
    case "history":
      return { ...state, history: msg.runs };
    case "sidebarRuns":
      return state;
    case "checkpoints":
      return {
        ...state,
        checkpoints: {
          ...state.checkpoints,
          [msg.runId]: { entries: msg.checkpoints, error: msg.error },
        },
      };
    case "sending":
      return { ...state, sending: msg.active };
    case "filePicked":
      return {
        ...state,
        picking: false,
        pickedFile: msg.path === null ? null : { id: ++pickSeq, path: msg.path },
      };
    case "compactionArchive":
      return {
        ...state,
        compactionArchive: {
          open: true,
          loading: false,
          compactionId: msg.compactionId,
          archive: msg.archive,
          error: msg.error,
        },
      };
    case "subagentDetail": {
      const next = mergeSubagentDetail(state.subagentDetail, msg);
      // 内容未变（重投帧、终态重复帧）就不新建 state：React 见到新对象会重渲整棵 chat 树，
      // 而弹层时间线每帧的重渲成本与已渲染行数成正比。
      return next === state.subagentDetail ? state : { ...state, subagentDetail: next };
    }
    case "subagentDetailEvents": {
      const next = mergeSubagentDetailEvents(state.subagentDetail, msg);
      // 同上：空增量帧 / 水位以下的整批重投（`applied === 0`）不得变成一次整树重渲。
      return next === state.subagentDetail ? state : { ...state, subagentDetail: next };
    }
    case "timelineRunPage":
      return mergeTimelineRunPage(state, msg);
    case "focusRun":
      return { ...state, focusRunId: msg.runId };
    case "notice":
    case "locale":
    case "shareLink":
    case "fileSearchResults":
    case "attachmentPreviewResult":
    case "composerCatalog":
    case "toolSelection":
    // Host messages this reducer holds no state for: the renderer answers them from its own
    // hooks, so acknowledging them here keeps the switch exhaustive without inventing state.
    case "savePasteResult":
    case "modelInteractionsResult":
    case "setFloatToolRail":
    case "toggleFloatToolRail":
      return state;
  }
  // Exhaustiveness guard: every `HostToWebview` member must have a branch above. Without it a
  // newly added host message would fall off the end of this reducer and hand `undefined` to React.
  const unhandled: never = msg;
  void unhandled;
  return state;
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "host":
      return applyHost(state, action.msg);
    case "setMode": {
      // 沙箱 scope 是用户的独立选择，**不随审批 mode 改写**：plan/readonly 的「仅可查看」由
      // `ComposerSandboxToggles.displayValue` 按 mode 派生显示，并由发送时的
      // `createRunFieldsFromComposer(mode, sandbox)` 强制 SANDBOX_POLICY_READ_ONLY 保证。
      // 若在此改写 state.sandboxScope，退出 plan/readonly 后就再也回不到用户原本的选择
      // （表现为「plan 自动切回后仍停留在 View only」）。
      return { ...state, mode: action.mode, runPolicy: runPolicyFromUiMode(action.mode) };
    }
    case "setRunPolicy":
      return {
        ...state,
        runPolicy: action.runPolicy,
        mode: uiModeFromRunPolicy(action.runPolicy),
        sandboxScope: sandboxScopeFromRunPolicy(action.runPolicy),
      };
    case "setSandboxScope":
      return { ...state, sandboxScope: action.sandboxScope };
    case "setMemoryPolicy":
      return { ...state, memoryPolicy: action.memoryPolicy };
    case "setToolSurface":
      return { ...state, toolSurface: action.toolSurface };
    case "setModel":
      return { ...state, modelId: action.modelId };
    case "toggleHistory":
      return { ...state, historyOpen: action.open ?? !state.historyOpen };
    case "pickStarted":
      return { ...state, picking: true, pickedFile: null };
    case "openSubagentDetail":
      if (state.subagentDetail.open && state.subagentDetail.runId === action.runId) return state;
      return {
        ...state,
        subagentDetail: {
          open: true,
          runId: action.runId,
          conversation: EMPTY_CONVERSATION,
          error: null,
        },
      };
    case "closeSubagentDetail":
      return {
        ...state,
        subagentDetail: { open: false, runId: "", conversation: EMPTY_CONVERSATION, error: null },
      };
    case "compactionArchiveRequested":
      return {
        ...state,
        compactionArchive: {
          open: true,
          loading: true,
          compactionId: action.compactionId,
          archive: null,
          error: null,
        },
      };
    case "compactionArchiveClosed":
      return {
        ...state,
        compactionArchive: {
          open: false,
          loading: false,
          compactionId: null,
          archive: null,
          error: null,
        },
      };
    case "checkpointsRequested":
      return {
        ...state,
        checkpoints: { ...state.checkpoints, [action.runId]: null },
      };
    case "checkpointsCollapsed": {
      const next = { ...state.checkpoints };
      delete next[action.runId];
      return { ...state, checkpoints: next };
    }
  }
}
