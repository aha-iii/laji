// Pure reducer turning `RunEvent`s into the `ConversationState` view model.
//
// Invariants (matching the daemon event contract in docs/ARCHITECTURE.md §4.1):
// - events are applied in `seq` order; duplicates (`seq <= lastSeq`) are ignored
//   because StreamRun may overlap replayed history with live events;
// - `tool_started` precedes `approval_requested` for the same `call_id`, so an
//   approval is attached to the existing tool card when present;
// - a terminal `status` event closes the run; nothing is expected afterwards.

import { parseBudgetLimitFromToolOutput } from "./budget-limit";
import { rollupRunChanges } from "./file-changes";
import { isPlanMergedChildRun } from "./plan-merge";
import { isContinueMergedChildRun } from "./run-continue";
import type { RunEvent, RunStatus } from "./events";
import { isTerminalStatus } from "./events";
import { subtaskModalPrompt } from "./subagent-display";
import { isSpawnSubagentToolName, isSubagentHandoffPrompt } from "./subagent-spawn";
import type {
  ApprovalDecision,
  ApprovalInfo,
  AssistantItem,
  ConversationState,
  DecisionSource,
  ModeSwitchDecision,
  ModeSwitchItem,
  PlanDecision,
  PlanItem,
  QuestionsItem,
  ReasoningItem,
  BudgetLimitKindName,
  RunItem,
  RunMeta,
  RunStreamState,
  RunView,
  SubagentItem,
  TokenUsage,
  ToolItem,
} from "./model";
import { EMPTY_CONVERSATION, ZERO_USAGE, approvalRiskFromWire } from "./model";
import { uiModeFromSwitchTarget } from "./ui-mode";

export type ConversationAction =
  | { type: "reset"; conversation?: ConversationState }
  /**
   * `status` seeds a turn rebuilt from daemon history, where `ListRuns`/`GetRun` already knows the
   * outcome. Without it a finished turn would read as still running until its `run_events` replay
   * delivered the status event, which blocks the composer on "a run is still in progress".
   * Omitted for runs created here, which legitimately start as `created`.
   */
  | { type: "runCreated"; run: RunMeta; status?: RunStatus }
  | { type: "runEvent"; runId: string; event: RunEvent }
  | { type: "streamEnded"; runId: string; error: string | null }
  /** Host-local stream health for one run; see `RunView.streamState`. */
  | {
      type: "streamState";
      runId: string;
      state: RunStreamState | null;
      attempt?: number | null;
      max?: number | null;
    }
  /** Mirror-stream health for a delegated child run; see `RunView.mirrorDesynced`. */
  | { type: "subagentMirrorHealth"; runId: string; desynced: boolean }
  /**
   * Host-only: clear a run row and replay `run_events` from seq 0 after a stream detach.
   * Status comes from the daemon (`GetRun`), not from the stale local projection.
   */
  | { type: "runPrepareReplay"; runId: string; status: RunStatus }
  | { type: "approvalDecided"; runId: string; callId: string; decision: Exclude<ApprovalDecision, "pending">; source: DecisionSource }
  /** Local plan decision (sent to the daemon); `planResolved` later confirms it and names the continuation run. */
  | { type: "planDecided"; runId: string; callId: string; decision: Exclude<PlanDecision, "pending"> }
  | { type: "modeSwitchDecided"; runId: string; callId: string; decision: Exclude<ModeSwitchDecision, "pending"> }
  | { type: "questionsDecided"; runId: string; callId: string; decision: Exclude<QuestionsItem["decision"], "pending">; answer: string | null };

export function createRunView(meta: RunMeta, status: RunStatus = "created"): RunView {
  return {
    ...meta,
    status,
    items: [],
    metrics: null,
    error: null,
    lastSeq: 0,
    endedAtMs: null,
    streamError: null,
    streamState: null,
    streamAttempt: null,
    streamAttemptMax: null,
    mirrorDesynced: false,
    changes: null,
    restored: null,
    todos: [],
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
  };
}

/**
 * 折叠实现在 `file-changes`：`run-continue` 也要用它重建续跑链各段的变更，而那个模块不能反向
 * 依赖本模块。这里保留出口，已有调用点与测试继续从这个路径取。
 */
export { rollupRunChanges };

/**
 * The newest rollback receipt in a run's timeline.
 *
 * Mirrors what the reducer stores when a `CheckpointRestored` event arrives, for views whose
 * run-level `restored` was lost in a rebuild (the cached cursor then hides the event from the
 * replay). Latest one wins: that is the same "last event applied" semantics the live path has.
 * Returns null when the run was never rolled back.
 */
export function lastRestoredFromItems(items: RunItem[]): RunView["restored"] {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.kind !== "checkpointRestored") continue;
    return {
      checkpointId: item.checkpointId,
      undoCheckpointId: item.undoCheckpointId,
      failed: item.failed,
    };
  }
  return null;
}

/**
 * Paths the host should check for existence on disk (deletions excluded: for those, absence is the
 * point of the row). Reads the summary when it is there and the per-call rows otherwise, so a run
 * whose summary never arrived still gets a real verdict instead of "cannot tell".
 */
export function changedFilePathsForRuns(runs: readonly RunView[]): string[] {
  return runs.flatMap((run) =>
    ((run.changes ?? rollupRunChanges(run.items))?.files ?? [])
      .filter((f) => f.kind !== "deleted")
      .map((f) => f.path),
  );
}

/**
 * Identity of every run's effective rollback receipt (run-level, else the newest timeline receipt).
 *
 * It changes exactly when a run's files may have flipped on disk — a rollback, or undoing one —
 * while the set of changed paths stays identical. A caller that keys its "do these files still
 * exist?" query on the paths alone keeps the stale verdict from before the flip and judges the
 * whole change card as vanished.
 */
export function restoreStateKey(runs: readonly RunView[]): string {
  return runs
    .map((run) => {
      const restored = run.restored ?? lastRestoredFromItems(run.items);
      return `${run.runId}:${restored?.checkpointId ?? ""}:${restored?.undoCheckpointId ?? ""}`;
    })
    .join("|");
}

/** Drop holes/null slots (IPC or stale cache); keeps reducer callbacks from throwing on `r.runId`. */
export function normalizeConversationState(state: ConversationState): ConversationState {
  if (!state.runs.length) return { runs: [] };
  const runs = state.runs.filter((r): r is RunView => r != null && typeof r.runId === "string" && r.runId !== "");
  return runs.length === state.runs.length ? state : { runs };
}

function runItemKey(item: RunItem): string {
  if (item.kind === "tool") return `tool:${item.callId}`;
  return `${item.kind}:${item.id}`;
}

/**
 * Whether `incoming` belongs to the same chat session as `prev` (multi-turn follow-up),
 * not a sidebar switch to an unrelated task. Overlap on run id is insufficient: a sparse
 * snapshot may only carry the latest turn while the renderer still holds earlier turns.
 */
export function conversationSameSession(
  prev: readonly RunView[],
  incoming: readonly RunView[],
  incomingParentRunId: string | null = null,
): boolean {
  if (prev.length === 0 || incoming.length === 0) return false;
  const prevIds = new Set(prev.map((r) => r.runId));
  if (incoming.some((r) => prevIds.has(r.runId))) return true;
  if (incoming.some((r) => r.parentRunId != null && prevIds.has(r.parentRunId))) return true;
  if (incomingParentRunId != null && prevIds.has(incomingParentRunId)) return true;
  return false;
}

/**
 * Bootstrap skeleton (run metadata from host) with an untrusted cache row per run.
 * Used by hosts and renderers for Cursor-style read path — cache never overrides
 * skeleton run ids; only fills items/lastSeq when cached lastSeq > 0.
 */
export function bootstrapFromUntrustedCache(
  skeleton: ConversationState,
  cached: ConversationState,
): ConversationState {
  const sk = normalizeConversationState(skeleton);
  const ca = normalizeConversationState(cached);
  if (sk.runs.length === 0) return ca;
  if (ca.runs.length === 0) return sk;
  const cachedById = new Map(ca.runs.map((r) => [r.runId, r]));
  const runs = sk.runs.map((row) => {
    const hit = cachedById.get(row.runId);
    if (!hit || hit.lastSeq <= 0) return row;
    return {
      ...row,
      status: hit.status,
      items: hit.items,
      metrics: hit.metrics,
      error: hit.error,
      lastSeq: hit.lastSeq,
      endedAtMs: hit.endedAtMs,
      streamError: hit.streamError,
      // `changes` 与 `restored` 都是终态之后才发的回执：镜像流可能还没收到它就断了，
      // 别用缓存里的空值盖掉 skeleton 里的权威值。
      changes: hit.changes ?? row.changes,
      restored: hit.restored ?? row.restored,
      todos: hit.todos,
      contextBreakdown: hit.contextBreakdown,
      queryRefined: hit.queryRefined,
      lastCompaction: hit.lastCompaction,
    };
  });
  return normalizeConversationState({ runs });
}

function runWallClockMs(run: RunView): number {
  for (let i = run.items.length - 1; i >= 0; i -= 1) {
    const item = run.items[i]!;
    if (item.kind === "tool") return item.startedAtMs;
    if (item.kind === "event") return item.timestampMs;
    if (item.kind === "reasoning" && item.startedAtMs) return item.startedAtMs;
  }
  return run.createdAtMs;
}

export function reduceConversation(state: ConversationState, action: ConversationAction): ConversationState {
  state = normalizeConversationState(state);
  switch (action.type) {
    case "reset":
      return normalizeConversationState(action.conversation ?? { runs: [] });
    case "runCreated":
      if (state.runs.some((r) => r?.runId === action.run.runId)) {
        return state;
      }
      return { runs: [...state.runs, createRunView(action.run, action.status)] };
    case "runEvent":
      return mapRun(state, action.runId, (run) => applyRunEvent(run, action.event));
    case "streamEnded":
      return mapRun(state, action.runId, (run) => applyStreamEnded(run, action.error));
    case "streamState":
      // 流健康是主机侧事实，不来自 daemon 事件：它一变界面就得跟上（时间线尾行 + 状态条）。
      // 注意它**不**碰 `status`：重连中的 run 仍然是 running，判 failed 是下一步才发生的事。
      return mapRun(state, action.runId, (run) => {
        const streamState = action.state ?? null;
        const streamAttempt = streamState ? (action.attempt ?? null) : null;
        const streamAttemptMax = streamState ? (action.max ?? null) : null;
        if (
          (run.streamState ?? null) === streamState &&
          (run.streamAttempt ?? null) === streamAttempt &&
          (run.streamAttemptMax ?? null) === streamAttemptMax
        ) {
          return run;
        }
        // 已经到终态的行不再挂「正在重连」：那一刻的收尾是 `streamEnded`（随后由暂停尾行接管）。
        if (streamState !== null && isTerminalStatus(run.status)) return run;
        return { ...run, streamState, streamAttempt, streamAttemptMax };
      });
    case "subagentMirrorHealth":
      // 陈旧呈现：主机一旦承认镜像流不可信，界面必须能从投影读出这件事，
      // 而不是继续拿一份旧快照编造具体动作。
      return mapRun(state, action.runId, (run) => {
        const desynced = action.desynced;
        if ((run.mirrorDesynced ?? false) === desynced) return run;
        return { ...run, mirrorDesynced: desynced };
      });
    case "runPrepareReplay":
      return mapRun(state, action.runId, (run) => applyRunPrepareReplay(run, action.status));
    case "approvalDecided":
      return mapRun(state, action.runId, (run) => applyApprovalDecision(run, action.callId, action.decision, action.source));
    case "planDecided":
      return mapRun(state, action.runId, (run) => applyPlanDecision(run, action.callId, action.decision));
    case "modeSwitchDecided":
      return mapRun(state, action.runId, (run) => applyModeSwitchDecision(run, action.callId, action.decision));
    case "questionsDecided":
      return mapRun(state, action.runId, (run) =>
        applyQuestionsDecision(run, action.callId, action.decision, action.answer),
      );
  }
}

function mapRun(state: ConversationState, runId: string, f: (run: RunView) => RunView): ConversationState {
  const idx = state.runs.findIndex((r) => r?.runId === runId);
  if (idx < 0) return state;
  const current = state.runs[idx];
  if (!current) return state;
  const next = f(current);
  // A mapper that produced nothing means "no change". Writing it would leave a hole in `runs`,
  // and every consumer indexes runs by `.runId`.
  if (!next || next === current) return state;
  const runs = state.runs.slice();
  runs[idx] = next;
  return { runs };
}

/** 附件路径比较键：统一分隔符 / 去掉 `./`，让实时值与 `mediaAttached` 事件值能去重。 */
function normalizeAttachmentPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function applyRunEvent(run: RunView, ev: RunEvent): RunView {
  /**
   * `mediaAttached` 不算累加事件：它只是把一条附件路径补进行里，去重靠路径本身（见下面的分支）。
   * 所以它不过 seq 闸门。
   *
   * 闸门的存在是为了让重放幂等（delta 必须按 seq 合并），但行的 `lastSeq` 可能**先于**重放就到终值：
   * 会话重开时磁盘缓存会把整行（含 `items` / 终值 `lastSeq`）搬进新骨架，而重新补回附件的
   * `media_attached` 事件序号比这个 `lastSeq` 小 —— 被拦掉后行里 `explicitPaths: []` 就再也补不回来，
   * 带图「继续」的那一轮重开后只剩文字。放它过去是无代价的：同一路径不会重复入列。
   */
  if (ev.kind !== "mediaAttached" && ev.seq !== 0 && ev.seq <= run.lastSeq) {
    return run;
  }
  const next: RunView = { ...run, lastSeq: Math.max(run.lastSeq, ev.seq) };
  switch (ev.kind) {
    case "status": {
      // A turn the daemon already reports as finished must not be dragged back to "running" by a
      // replayed log: opening a session replays every stored `status` event, including the
      // `executing` one that preceded the final state. Letting it land made a finished turn look
      // live again — thought blocks breathing, sub-agent cards spinning, `workingCount` flipping
      // between 0 and 1 — until the terminal status caught up. Once a run is terminal, only a
      // terminal status is a fact about it. (`lastSeq` advanced above, so replay stays idempotent.)
      if (!isTerminalStatus(ev.status) && isTerminalStatus(run.status)) return next;
      next.status = ev.status;
      if (isTerminalStatus(ev.status)) {
        next.endedAtMs = ev.timestampMs || runWallClockMs(run);
        next.items = closeOpenItems(next.items, ev.status);
      }
      return next;
    }
    case "delta":
      next.items = appendDelta(next.items, ev.text, ev.seq);
      return next;
    case "reasoning":
      next.items = appendReasoning(next.items, ev.text, ev.seq, ev.timestampMs);
      return next;
    case "reasoningFinished":
      next.items = appendReasoningFinished(next.items, ev);
      return next;
    case "toolArgsStreaming": {
      const id = `tool-${ev.callId || `pending-${ev.toolName}`}`;
      if (next.items.some((i) => i.kind === "tool" && i.id === id)) return next;
      const item: ToolItem = {
        kind: "tool",
        id,
        callId: ev.callId,
        toolName: ev.toolName,
        argumentsJson: "",
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: ev.timestampMs,
        argsStreaming: true,
      };
      next.items = [...next.items, item];
      return next;
    }
    case "toolStarted": {
      const pending = findArgsStreamingItem(next.items, ev.callId, ev.toolName);
      const item: ToolItem = {
        kind: "tool",
        id: `tool-${ev.callId}`,
        callId: ev.callId,
        toolName: ev.toolName,
        argumentsJson: ev.argumentsJson,
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        // Keep the placeholder's start so the row does not reset when the arguments land.
        startedAtMs: pending ? pending.startedAtMs : ev.timestampMs,
        writePreview: ev.preview !== "" ? ev.preview : undefined,
        intent: ev.intent !== "" ? ev.intent : undefined,
      };
      next.items = pending
        ? next.items.map((i) => (i === pending ? item : i))
        : [...next.items, item];
      return next;
    }
    case "toolOutputDelta":
      next.items = appendToolOutput(next.items, ev);
      return next;
    case "toolProgress":
      next.items = applyToolProgress(next.items, ev);
      return next;
    case "toolFinished": {
      next.items = finishTool(next.items, ev);
      next.items = maybeAppendBudgetLimitFromTool(next.items, ev);
      return next;
    }
    case "budgetLimit":
      next.items = appendBudgetLimitItem(next.items, ev.used, ev.max, ev.limitKind, ev.seq);
      return next;
    case "approval":
      next.items = attachApproval(next.items, {
        callId: ev.callId,
        toolName: ev.toolName,
        argumentsJson: ev.argumentsJson,
        reason: ev.reason,
        preview: ev.preview,
        // 三者都是后加的字段：旧 daemon（或测试夹）不带时留空，UI 据此退回「只有原因」的旧样子。
        source: ev.source !== undefined && ev.source !== "" ? ev.source : undefined,
        risk: approvalRiskFromWire(ev.risk ?? ""),
        timeoutSecs: ev.timeoutSecs !== undefined && ev.timeoutSecs > 0 ? ev.timeoutSecs : undefined,
        decision: "pending",
      });
      // Same guard as `status`: a turn the daemon already reports as finished must not be dragged
      // back to `awaiting` by a replayed log. Replay delivers every stored `approval_requested`,
      // which then read as live for a few dozen milliseconds until `tool_finished` closed it (the
      // host debounces its dialogs for exactly that reason) — and that window is what lit the
      // composer's 「运行中 / 待审批」 pills on a session whose turns are all over.
      if (!isTerminalStatus(run.status)) next.status = "awaiting";
      return next;
    case "metrics":
      next.metrics = {
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
        toolCalls: ev.toolCalls,
        wallMs: ev.wallMs,
        costUsdMicros: ev.costUsdMicros,
        cacheReadTokens: ev.cacheReadTokens,
        cached: ev.cached,
        profile: ev.profile,
        modelCalls: ev.modelCalls,
      };
      return next;
    case "modelFallback":
      next.items = [
        ...next.items,
        {
          kind: "modelFallback",
          id: `mf-${ev.seq}`,
          fromProfile: ev.fromProfile,
          toProfile: ev.toProfile,
          fromModel: ev.fromModel,
          toModel: ev.toModel,
          reason: ev.reason,
        },
      ];
      // The run summary reports the model actually used; the header label follows it.
      if (ev.toModel !== "") next.modelId = ev.toModel;
      return next;
    case "mcpConnectorExcluded":
      next.items = [
        ...next.items,
        {
          kind: "mcpConnectorExcluded",
          id: `mcp-x-${ev.seq}`,
          server: ev.server,
          toolName: ev.toolName,
          reason: ev.reason,
          toolsRemoved: ev.toolsRemoved,
        },
      ];
      return next;
    case "mediaRejected":
      next.items = [
        ...next.items,
        {
          kind: "mediaRejected",
          id: `media-x-${ev.seq}`,
          path: ev.path,
          reason: ev.reason,
        },
      ];
      return next;
    case "error":
      next.error = { code: ev.code, message: ev.message };
      next.items = [...next.items, { kind: "error", id: `err-${ev.seq}`, code: ev.code, message: ev.message }];
      return next;
    case "filesChanged":
      if (ev.isSummary) {
        // The summary duplicates the per-call cards; keep it out of the timeline and show it in the footer.
        next.changes = { checkpointId: ev.checkpointId, files: ev.files };
        return next;
      }
      next.items = [...next.items, { kind: "filesChanged", id: `fc-${ev.seq}`, checkpointId: ev.checkpointId, files: ev.files, isSummary: false }];
      return next;
    case "memoryWritten":
      next.items = [
        ...next.items,
        {
          kind: "memoryWritten",
          id: `mw-${ev.seq}`,
          action: ev.action,
          outcome: ev.outcome,
          note: ev.note,
          entryId: ev.entryId,
          reason: ev.reason,
        },
      ];
      return next;
    case "contextCompacted":
      next.lastCompaction = {
        kind: "contextCompacted",
        id: `cc-${ev.seq}`,
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        messagesBefore: ev.messagesBefore,
        messagesAfter: ev.messagesAfter,
        summarizedByModel: ev.summarizedByModel,
        prunedChars: ev.prunedChars,
        collapsedReads: ev.collapsedReads,
        cacheAwareSummary: ev.cacheAwareSummary,
        compactionId: ev.compactionId,
        strippedImages: ev.strippedImages,
        downsampledImages: ev.downsampledImages,
        omittedImagePaths: ev.omittedImagePaths,
      };
      next.items = [
        ...next.items,
        next.lastCompaction,
      ];
      return next;
    case "contextBreakdown": {
      const row = {
        kind: "contextBreakdown" as const,
        id: `cb-${ev.seq}`,
        requestPressureTokens: ev.requestPressureTokens,
        staticPrefixTokens: ev.staticPrefixTokens,
        dynamicContextTokens: ev.dynamicContextTokens,
        historyTokens: ev.historyTokens,
        maxContextTokens: ev.maxContextTokens,
        pressureRatio: ev.pressureRatio,
        estimatedFromProvider: ev.estimatedFromProvider,
        recentActions: ev.recentActions,
      };
      next.contextBreakdown = row;
      // A breakdown is a snapshot of *current* pressure, so a run keeps one row and refreshes it in
      // place. Appending a row per event (the old behaviour) grew a long session's item list into the
      // thousands — 2304 rows / 221.6MB in the worst on-disk timeline measured — while only the
      // newest row is ever read.
      for (let i = next.items.length - 1; i >= 0; i -= 1) {
        if (next.items[i]!.kind !== "contextBreakdown") continue;
        const items = next.items.slice();
        items[i] = row;
        next.items = items;
        return next;
      }
      next.items = [...next.items, row];
      return next;
    }
    case "queryRefined": {
      const row = {
        kind: "queryRefined" as const,
        id: `qr-${ev.seq}`,
        searchQueries: ev.searchQueries,
        intent: ev.intent,
        byModel: ev.byModel,
      };
      next.queryRefined = row;
      next.items = [...next.items, row];
      return next;
    }
    case "intentRouted": {
      const row = {
        kind: "intentRouted" as const,
        id: `ir-${ev.seq}`,
        requestedSurface: ev.requestedSurface,
        effectiveSurface: ev.effectiveSurface,
        intent: ev.intent,
        tier: ev.tier,
        reasons: ev.reasons,
        suppressRepoTools: ev.suppressRepoTools,
      };
      next.items = [...next.items, row];
      return next;
    }
    case "checkpointRestored": {
      // Two producers report the same restore: the daemon's stored event (after the terminal
      // status, on replay, with a real seq) and the event the host synthesises from the
      // RestoreCheckpoint response, which carries `seq: 0` and therefore walks straight through
      // the idempotence gate above. Rendering both gave one restore two identical notes — merge
      // on the checkpoints themselves and keep the first row's id so snapshot bases stay put.
      next.restored = { checkpointId: ev.checkpointId, undoCheckpointId: ev.undoCheckpointId, failed: ev.failed };
      const row = {
        kind: "checkpointRestored" as const,
        id: `cr-${ev.seq || ev.undoCheckpointId}`,
        checkpointId: ev.checkpointId,
        undoCheckpointId: ev.undoCheckpointId,
        restored: ev.restored,
        deleted: ev.deleted,
        skipped: ev.skipped,
        failed: ev.failed,
      };
      const dup = next.items.findIndex(
        (i) =>
          i.kind === "checkpointRestored" &&
          i.checkpointId === ev.checkpointId &&
          i.undoCheckpointId === ev.undoCheckpointId,
      );
      if (dup >= 0) {
        const items = next.items.slice();
        items[dup] = { ...row, id: items[dup]!.id };
        next.items = items;
        return next;
      }
      next.items = [...next.items, row];
      return next;
    }
    case "subagentStarted": {
      const childRunId = ev.childRunId.trim();
      const id = childRunId ? `sub-${childRunId}` : `sub-seq-${ev.seq}`;
      const dup = next.items.findIndex((i) => i.kind === "subagent" && (i.id === id || (childRunId && i.childRunId === childRunId)));
      if (dup >= 0) {
        const existing = next.items[dup] as SubagentItem;
        const out = next.items.slice();
        out[dup] = {
          ...existing,
          id: childRunId ? `sub-${childRunId}` : existing.id,
          childRunId: childRunId || existing.childRunId,
          task: ev.task || existing.task,
          subagentKind: ev.subagentKind || existing.subagentKind,
          status: "executing",
        };
        next.items = out;
        return next;
      }
      const item: SubagentItem = {
        kind: "subagent",
        id,
        childRunId,
        task: ev.task,
        subagentKind: ev.subagentKind,
        status: "executing",
        summaryLen: 0,
      };
      next.items = [...next.items, item];
      return next;
    }
    case "subagentFinished":
      next.items = finishSubagent(next.items, ev);
      return next;
    case "questionsProposed": {
      const item: QuestionsItem = {
        kind: "questions",
        id: `questions-${ev.seq}`,
        callId: ev.callId,
        prompt: ev.prompt,
        options: ev.options.map((o) => ({ id: o.id, label: o.label })),
        allowCustom: ev.allowCustom ?? true,
        customOptionId: ev.customOptionId ?? "other",
        multiSelect: ev.multiSelect ?? false,
        steps: ev.steps?.map((s) => ({
          prompt: s.prompt,
          options: s.options.map((o) => ({ id: o.id, label: o.label })),
          allowCustom: s.allowCustom ?? true,
          customOptionId: s.customOptionId ?? "other",
          multiSelect: s.multiSelect ?? false,
        })),
        decision: "pending",
        answer: null,
      };
      next.items = [...next.items, item];
      next.status = "awaiting";
      return next;
    }
    case "questionsResolved":
      next.items = resolveQuestions(next.items, ev);
      if (next.items.some((i) => i.kind === "questions" && i.decision === "pending")) {
        next.status = "awaiting";
      }
      return next;
    case "modeSwitchRequested": {
      const item: ModeSwitchItem = {
        kind: "modeSwitch",
        id: `mode-${ev.seq}`,
        callId: ev.callId,
        targetMode: ev.targetMode,
        reason: ev.reason,
        decision: "pending",
        continuationRunId: null,
      };
      next.items = [...next.items, item];
      next.status = "awaiting";
      return next;
    }
    case "modeSwitchResolved": {
      next.items = resolveModeSwitch(next.items, ev);
      if (ev.approved) {
        next.mode = uiModeFromSwitchTarget(ev.targetMode);
      }
      return maybeResumeExecuting(next);
    }
    case "planProposed": {
      const item: PlanItem = {
        kind: "plan",
        id: `plan-${ev.seq}`,
        callId: ev.callId,
        planMarkdown: ev.planMarkdown,
        planPath: ev.planPath,
        decision: "pending",
        continuationRunId: null,
      };
      next.items = [...next.items, item];
      next.status = "awaiting";
      return next;
    }
    case "planResolved": {
      next.items = resolvePlan(next.items, ev);
      if (ev.approved) {
      // 旧 daemon 才发这条事件（旧语义：批准后在同 Run 内执行）。计划即终点的 daemon 不发，
      // 计划卡保持 pending 直到客户端点 Build / 拒绝。保留分支是为了重放旧会话。
        next.mode = "auto";
      }
      return maybeResumeExecuting(next);
    }
    case "todosUpdated": {
      // Model/daemon may emit an empty list mid-run (retry/compaction); do not wipe the checklist.
      if (ev.todos.length === 0 && run.todos.length > 0 && !isTerminalStatus(run.status)) {
        return run;
      }
      const prevInProgress = new Set(
        run.todos.filter((t) => t.status === "in_progress").map((t) => t.id),
      );
      const newlyStarted = ev.todos.filter(
        (t) => t.status === "in_progress" && !prevInProgress.has(t.id),
      );
      // 只对「从没在这一段 run 里出现过开始行」的步骤补痕迹行：模型跳步
      // （pending → completed）和续跑里出场即完成的步骤，否则它们在时间线上完全没有踪迹。
      const markedIds = new Set(
        run.items
          .filter(
            (i): i is Extract<RunItem, { kind: "todoStarted" | "todoFinished" }> =>
              i.kind === "todoStarted" || i.kind === "todoFinished",
          )
          .map((i) => i.todoId),
      );
      const prevById = new Map(run.todos.map((t) => [t.id, t.status]));
      const finishedRows = ev.todos.filter((t) => {
        if (t.status !== "completed" && t.status !== "cancelled") return false;
        if (markedIds.has(t.id)) return false;
        const prev = prevById.get(t.id);
        // 之前就已经是这个终态：这一轮没有新的迁移，别重复记。
        return !(prev === "completed" || prev === "cancelled");
      });
      next.todos = ev.todos;
      if (newlyStarted.length > 0 || finishedRows.length > 0) {
        next.items = [
          ...next.items,
          // 终态行排在前：清单按执行顺序单调（已完成的步骤一定在 in_progress 之前），
          // 否则这一步的痕迹会被后一步的 bundle 吞掉。
          ...finishedRows.map((todo) => ({
            kind: "todoFinished" as const,
            id: `todo-finished-${ev.seq}-${todo.id}`,
            todoId: todo.id,
            content: todo.content,
            status: todo.status as "completed" | "cancelled",
            timestampMs: ev.timestampMs,
          })),
          ...newlyStarted.map((todo) => ({
            kind: "todoStarted" as const,
            id: `todo-started-${ev.seq}-${todo.id}`,
            todoId: todo.id,
            content: todo.content,
            timestampMs: ev.timestampMs,
          })),
        ];
      }
      return next;
    }
    case "unknown":
      if (ev.payloadName === "_unmapped") return next;
      next.items = [
        ...next.items,
        { kind: "event", id: `evt-${ev.seq}`, payloadName: ev.payloadName, detailJson: ev.detailJson, timestampMs: ev.timestampMs },
      ];
      return next;
    // Bookkeeping events with no card of their own; only the sequence advances.
    // `toolResultPruned` records that a tool result was trimmed to fit the context budget.
    // `queryClarification` marks a run that ended by asking the user something — the daemon
    // already sends that question as assistant text (`QueryClarificationRequested` in
    // event.proto), so adding an item here would show it twice.
    case "toolResultPruned":
    case "queryClarification":
      return next;
    // User attachments（粘贴/拖入的图片）只在 RunMeta 里展示，重启后 RunSummary 带不回它们；
    // run_events 是唯一持久源，所以重播时按序补回展示路径（实时已带上的同路径忽略）。
    case "mediaAttached": {
      if (ev.source !== "user") return next;
      const path = normalizeAttachmentPath(ev.path);
      if (path === "") return next;
      const prev = next.explicitPaths ?? [];
      if (prev.some((p) => normalizeAttachmentPath(p) === path)) return next;
      next.explicitPaths = [...prev, path];
      return next;
    }
    default: {
      // A daemon event kind this switch does not handle must leave the run intact. Falling out
      // of the switch returned `undefined`, which `mapRun` then wrote into `conversation.runs`
      // as a hole — every later `runs.find((r) => r.runId === …)` threw on it.
      const unhandled: never = ev;
      void unhandled;
      return next;
    }
  }
}

function finishSubagent(items: RunItem[], ev: Extract<RunEvent, { kind: "subagentFinished" }>): RunItem[] {
  const idx = items.findIndex((i) => i.kind === "subagent" && i.childRunId === ev.childRunId);
  if (idx < 0) {
    // Finished without a start (should not happen); keep the data visible.
    const orphan: SubagentItem = {
      kind: "subagent",
      id: `sub-${ev.childRunId}`,
      childRunId: ev.childRunId,
      task: "",
      subagentKind: "",
      status: ev.status,
      summaryLen: ev.summaryLen,
    };
    return [...items, orphan];
  }
  const out = items.slice();
  out[idx] = { ...(items[idx] as SubagentItem), status: ev.status, summaryLen: ev.summaryLen };
  return out;
}

/**
 * `ModeSwitchResolved` carries no `call_id` (see event.proto), so the decision applies to the
 * card still awaiting one — a run holds at most one, since it sits in `awaiting` until decided.
 * Matching on a call id the daemon never sends left the card pending forever.
 */
function runHasPendingUserInput(items: RunItem[]): boolean {
  return items.some(
    (item) =>
      (item.kind === "modeSwitch" && item.decision === "pending") ||
      (item.kind === "plan" && item.decision === "pending") ||
      (item.kind === "questions" && item.decision === "pending") ||
      (item.kind === "tool" && item.state === "awaiting"),
  );
}

function maybeResumeExecuting(run: RunView): RunView {
  if (run.status !== "awaiting") return run;
  if (runHasPendingUserInput(run.items)) return run;
  return { ...run, status: "executing" };
}

function resolveModeSwitch(
  items: RunItem[],
  ev: Extract<RunEvent, { kind: "modeSwitchResolved" }>,
): RunItem[] {
  let changed = false;
  const out = items.map((item): RunItem => {
    if (item.kind !== "modeSwitch" || item.decision !== "pending") return item;
    changed = true;
    return {
      ...item,
      decision: ev.approved ? "approved" : "rejected",
      continuationRunId: ev.continuationRunId || null,
    };
  });
  return changed ? out : items;
}

function resolveQuestions(items: RunItem[], ev: Extract<RunEvent, { kind: "questionsResolved" }>): RunItem[] {
  return items.map((item): RunItem => {
    if (item.kind !== "questions" || item.callId !== ev.callId) return item;
    return {
      ...item,
      decision: ev.skipped ? "skipped" : "answered",
      answer: ev.skipped ? null : ev.answer,
    };
  });
}

/** `PlanResolved` is authoritative: on replay there is no local decision, so infer it from the event. */
function resolvePlan(items: RunItem[], ev: Extract<RunEvent, { kind: "planResolved" }>): RunItem[] {
  let changed = false;
  const out = items.map((item): RunItem => {
    if (item.kind !== "plan") return item;
    changed = true;
    const decision: PlanDecision = !ev.approved ? "rejected" : ev.edited ? "edited" : "approved";
    return { ...item, decision, continuationRunId: ev.continuationRunId || null };
  });
  return changed ? out : items;
}

export function applyPlanDecision(run: RunView, callId: string, decision: Exclude<PlanDecision, "pending">): RunView {
  let changed = false;
  const items = run.items.map((item): RunItem => {
    if (item.kind === "plan" && item.callId === callId && item.decision === "pending") {
      changed = true;
      return { ...item, decision };
    }
    return item;
  });
  if (!changed) return run;
  return { ...run, items, status: run.status === "awaiting" ? "executing" : run.status };
}

export function applyModeSwitchDecision(
  run: RunView,
  callId: string,
  decision: Exclude<ModeSwitchDecision, "pending">,
): RunView {
  let changed = false;
  const items = run.items.map((item): RunItem => {
    if (item.kind === "modeSwitch" && item.callId === callId && item.decision === "pending") {
      changed = true;
      return { ...item, decision };
    }
    return item;
  });
  if (!changed) return run;
  return { ...run, items, status: run.status === "awaiting" ? "executing" : run.status };
}

export function applyQuestionsDecision(
  run: RunView,
  callId: string,
  decision: Exclude<QuestionsItem["decision"], "pending">,
  answer: string | null,
): RunView {
  let changed = false;
  const items = run.items.map((item): RunItem => {
    if (item.kind === "questions" && item.callId === callId && item.decision === "pending") {
      changed = true;
      return { ...item, decision, answer };
    }
    return item;
  });
  if (!changed) return run;
  return { ...run, items, status: run.status === "awaiting" ? "executing" : run.status };
}

/** Plan proposals still waiting for the user (one per plan-mode run at most). */
export function pendingPlans(state: ConversationState): Array<{ runId: string; plan: PlanItem }> {
  const out: Array<{ runId: string; plan: PlanItem }> = [];
  for (const run of normalizeConversationState(state).runs) {
    // 计划 Run 交付计划就 Completed，所以 `completed` 里的 pending 计划正是等待用户 Build 的那张卡；
    // 只有 cancel / failed 收尾时 `closeOpenItems` 会把它标成 rejected。
    if (isTerminalStatus(run.status) && run.status !== "completed") continue;
    for (const item of run.items) {
      if (item.kind === "plan" && item.decision === "pending") out.push({ runId: run.runId, plan: item });
    }
  }
  return out;
}

/** Clarification cards (`builtin:ask_questions`) still waiting for an answer. */
export function pendingQuestions(state: ConversationState): Array<{ runId: string; item: QuestionsItem }> {
  const out: Array<{ runId: string; item: QuestionsItem }> = [];
  for (const run of normalizeConversationState(state).runs) {
    for (const item of run.items) {
      if (item.kind === "questions" && item.decision === "pending") {
        out.push({ runId: run.runId, item });
      }
    }
  }
  return out;
}

/** First pending clarification card; shown above the composer (Cursor-style). */
export function firstPendingQuestion(state: ConversationState): { runId: string; item: QuestionsItem } | null {
  return pendingQuestions(state)[0] ?? null;
}

/**
 * Mode-switch proposals still waiting for the user.
 *
 * Same terminal rule as `pendingPlans`: a finished turn's open proposal was already rejected by
 * `closeOpenItems`, so a lingering one must not keep nagging from the attention dock.
 */
export function pendingModeSwitches(state: ConversationState): Array<{ runId: string; item: ModeSwitchItem }> {
  const out: Array<{ runId: string; item: ModeSwitchItem }> = [];
  for (const run of normalizeConversationState(state).runs) {
    if (isTerminalStatus(run.status)) continue;
    for (const item of run.items) {
      if (item.kind === "modeSwitch" && item.decision === "pending") out.push({ runId: run.runId, item });
    }
  }
  return out;
}

/** First pending plan card; docked above the composer like Questions. */
export function firstPendingPlan(state: ConversationState): { runId: string; plan: PlanItem } | null {
  return pendingPlans(state)[0] ?? null;
}

function appendDelta(items: RunItem[], text: string, seq: number): RunItem[] {
  if (text === "") return items;
  const last = items[items.length - 1];
  if (last && last.kind === "assistant") {
    const merged: AssistantItem = { ...last, text: last.text + text };
    return [...items.slice(0, -1), merged];
  }
  return [...items, { kind: "assistant", id: `asst-${seq}`, text }];
}

/** Consecutive reasoning deltas merge into one block; answer text or a tool call starts a new one. */
function appendReasoning(items: RunItem[], text: string, seq: number, timestampMs: number): RunItem[] {
  if (text === "") return items;
  const last = items[items.length - 1];
  if (last && last.kind === "reasoning") {
    const merged: ReasoningItem = { ...last, text: last.text + text };
    return [...items.slice(0, -1), merged];
  }
  return [...items, { kind: "reasoning", id: `think-${seq}`, text, startedAtMs: timestampMs }];
}

/**
 * Close the turn's reasoning block with an inert tail item — see `ReasoningFinishedItem`.
 *
 * Why an item instead of a flag: every "is this row still live?" check in the stream is
 * `last.id === item.id`, so moving the tail off the reasoning row is enough to stop the Think
 * shimmer, end an explore burst, and let the tail fall through to 「规划下一步」 while the model
 * is still streaming tool-call arguments. Nothing else has to learn about this kind.
 */
function appendReasoningFinished(
  items: RunItem[],
  ev: Extract<RunEvent, { kind: "reasoningFinished" }>,
): RunItem[] {
  const last = items[items.length - 1];
  // 幂等：daemon 每轮最多发一次，但流重连 / 历史重放可能重复，标记堆在尾部只是噪声。
  if (last?.kind === "reasoningFinished") return items;
  return [
    ...items,
    {
      kind: "reasoningFinished",
      id: `reasoning-end-${ev.seq}`,
      reason: ev.reason,
      reasoningBytes: ev.reasoningBytes,
      endedAtMs: ev.timestampMs,
    },
  ];
}

function applyToolProgress(
  items: RunItem[],
  ev: Extract<RunEvent, { kind: "toolProgress" }>,
): RunItem[] {
  const idx = items.findIndex((i) => i.kind === "tool" && i.callId === ev.callId);
  if (idx < 0) return items;
  const tool = items[idx] as ToolItem;
  const detail = ev.detail?.trim() || "";
  let progressSteps = tool.progressSteps;
  if (detail) {
    const prev = tool.progressSteps ?? [];
    if (prev[prev.length - 1] !== detail) {
      const next = [...prev, detail];
      progressSteps = next.length > 120 ? next.slice(next.length - 120) : next;
    }
  }
  const updated: ToolItem = {
    ...tool,
    progressPhase: ev.phase || tool.progressPhase,
    progressDetail: ev.detail || tool.progressDetail,
    progressSteps,
    progressDone: ev.done > 0 || ev.total > 0 ? ev.done : tool.progressDone,
    progressTotal: ev.total > 0 ? ev.total : tool.progressTotal,
  };
  const out = items.slice();
  out[idx] = updated;
  return out;
}

function appendToolOutput(
  items: RunItem[],
  ev: Extract<RunEvent, { kind: "toolOutputDelta" }>,
): RunItem[] {
  const idx = items.findIndex((i) => i.kind === "tool" && i.callId === ev.callId);
  if (idx < 0) {
    return items;
  }
  const tool = items[idx] as ToolItem;
  const updated: ToolItem = {
    ...tool,
    output: tool.output + ev.text,
    outputBytes: tool.outputBytes + ev.text.length,
  };
  const out = items.slice();
  out[idx] = updated;
  return out;
}

function appendBudgetLimitItem(
  items: RunItem[],
  used: number,
  max: number,
  limitKind: BudgetLimitKindName,
  seq: number,
): RunItem[] {
  if (items.some((i) => i.kind === "budgetLimit")) return items;
  return [
    ...items,
    {
      kind: "budgetLimit",
      id: `budget-${seq}`,
      used: used || max,
      max,
      limitKind,
    },
  ];
}

function maybeAppendBudgetLimitFromTool(
  items: RunItem[],
  ev: Extract<RunEvent, { kind: "toolFinished" }>,
): RunItem[] {
  if (ev.ok) return items;
  const parsed = parseBudgetLimitFromToolOutput(ev.output);
  if (!parsed) return items;
  return appendBudgetLimitItem(items, parsed.used, parsed.max, parsed.limitKind, ev.seq);
}

function finishTool(items: RunItem[], ev: Extract<RunEvent, { kind: "toolFinished" }>): RunItem[] {
  const idx = items.findIndex((i) => i.kind === "tool" && i.callId === ev.callId);
  if (idx < 0) {
    // Finished without a matching start (should not happen; keep the data visible).
    const orphan: ToolItem = {
      kind: "tool",
      id: `tool-${ev.callId}`,
      callId: ev.callId,
      toolName: "unknown",
      argumentsJson: "",
      state: ev.ok ? "ok" : "failed",
      output: ev.output,
      outputBytes: ev.outputBytes,
      durationMs: ev.durationMs,
      startedAtMs: ev.timestampMs,
    };
    return [...items, orphan];
  }
  const tool = items[idx] as ToolItem;
  let approval = tool.approval;
  if (approval && approval.decision === "pending") {
    // No local decision recorded (e.g. history replay or decided via CLI): infer from the outcome.
    approval = { ...approval, decision: ev.ok ? "allowed" : "denied", decidedBy: "daemon" };
  }
  const updated: ToolItem = {
    ...tool,
    state: ev.ok ? "ok" : "failed",
    output: ev.output,
    outputBytes: ev.outputBytes,
    durationMs: ev.durationMs,
    approval,
    ...(ev.sideEvidence ? { sideEvidence: ev.sideEvidence } : {}),
  };
  const out = items.slice();
  out[idx] = updated;
  return out;
}

function attachApproval(items: RunItem[], approval: ApprovalInfo): RunItem[] {
  const idx = items.findIndex((i) => i.kind === "tool" && i.callId === approval.callId);
  if (idx < 0) {
    return [...items, { kind: "approval", id: `appr-${approval.callId}`, approval }];
  }
  const tool = items[idx] as ToolItem;
  const out = items.slice();
  out[idx] = { ...tool, state: "awaiting", approval };
  return out;
}

export function applyApprovalDecision(
  run: RunView,
  callId: string,
  decision: Exclude<ApprovalDecision, "pending">,
  source: DecisionSource,
): RunView {
  let changed = false;
  const items = run.items.map((item): RunItem => {
    if (item.kind === "tool" && item.callId === callId && item.approval && item.approval.decision === "pending") {
      changed = true;
      return { ...item, state: "running", approval: { ...item.approval, decision, decidedBy: source } };
    }
    if (item.kind === "approval" && item.approval.callId === callId && item.approval.decision === "pending") {
      changed = true;
      return { ...item, approval: { ...item.approval, decision, decidedBy: source } };
    }
    return item;
  });
  if (!changed) return run;
  return { ...run, items, status: run.status === "awaiting" ? "executing" : run.status };
}

function applyStreamEnded(run: RunView, error: string | null): RunView {
  if (isTerminalStatus(run.status)) {
    return error ? { ...run, streamError: error } : run;
  }
  // Stream closed before a terminal status: the daemon went away or the client
  // lost the connection. Surface it as a failed run so the UI does not spin forever.
  return {
    ...run,
    status: "failed",
    streamError: error ?? "event stream closed before the run reached a terminal state",
    endedAtMs: runWallClockMs(run),
    items: closeOpenItems(run.items, "failed"),
  };
}

/** Drop local projection so a full StreamRun replay can rebuild items from `run_events`. */
function applyRunPrepareReplay(run: RunView, status: RunStatus): RunView {
  const terminal = isTerminalStatus(status);
  return {
    ...run,
    status,
    items: [],
    lastSeq: 0,
    streamError: null,
    endedAtMs: terminal ? run.endedAtMs : null,
    error: terminal ? run.error : null,
  };
}

/** On a terminal status, running / awaiting tool cards cannot complete anymore. */
/**
 * The placeholder row created by `tool_args_streaming`, if this `tool_started` belongs to it.
 *
 * Matched by `call_id` first. Providers that only learn the id at block start send `""`, so a
 * pending row for the same tool name is reused rather than leaving an orphan placeholder behind.
 */
function findArgsStreamingItem(
  items: readonly RunItem[],
  callId: string,
  toolName: string,
): ToolItem | undefined {
  const pending = items.filter((i): i is ToolItem => i.kind === "tool" && i.argsStreaming === true);
  return (
    pending.find((i) => callId !== "" && i.callId === callId) ??
    pending.find((i) => i.callId === "" && i.toolName === toolName) ??
    pending.find((i) => i.toolName === toolName)
  );
}

function closeOpenItems(items: RunItem[], status: RunStatus): RunItem[] {
  let changed = false;
  const out = items.map((item): RunItem => {
    if (item.kind === "tool" && (item.state === "running" || item.state === "awaiting")) {
      changed = true;
      const approval =
        item.approval && item.approval.decision === "pending"
          ? { ...item.approval, decision: "denied" as const, decidedBy: "daemon" as const }
          : item.approval;
      return { ...item, state: "failed", approval, output: item.output || `run ${status} before the tool finished` };
    }
    if (item.kind === "approval" && item.approval.decision === "pending") {
      changed = true;
      return { ...item, approval: { ...item.approval, decision: "denied", decidedBy: "daemon" } };
    }
    // A plan still pending at termination was rejected (cancel / timeout) — except on `completed`:
    // Plan 模式的 Run 交付计划就结束，计划卡保持 pending 才能等到用户的 Build / 拒绝。
    if (item.kind === "plan" && item.decision === "pending" && status !== "completed") {
      changed = true;
      return { ...item, decision: "rejected" };
    }
    // A clarification card still pending at termination can no longer be answered: leaving it
    // `pending` keeps it docked above the composer, and every button click is a stale ApproveTool
    // the host rejects with "no pending approval".
    if (item.kind === "questions" && item.decision === "pending") {
      changed = true;
      return { ...item, decision: "skipped" };
    }
    // Same shape as Questions: an unresolved mode-switch card cannot be acted on once the run ended.
    if (item.kind === "modeSwitch" && item.decision === "pending") {
      changed = true;
      return { ...item, decision: "rejected" };
    }
    if (item.kind === "subagent" && !isTerminalStatus(item.status)) {
      changed = true;
      return { ...item, status: status === "completed" ? "unknown" : status };
    }
    return item;
  });
  return changed ? out : items;
}

/** Pending approvals across the conversation (host uses this for native notifications). */
export function pendingApprovals(state: ConversationState): Array<{ runId: string; approval: ApprovalInfo }> {
  const out: Array<{ runId: string; approval: ApprovalInfo }> = [];
  for (const run of normalizeConversationState(state).runs) {
    // A finished turn cannot still be waiting for a decision: `closeOpenItems` denies whatever was
    // open when it ended. Items that read pending here are replay artifacts (a stored approval
    // event re-delivered before its outcome), and reporting them makes the UI flash「待审批」.
    if (isTerminalStatus(run.status)) continue;
    for (const item of run.items) {
      if (item.kind === "tool" && item.approval?.decision === "pending") {
        out.push({ runId: run.runId, approval: item.approval });
      } else if (item.kind === "approval" && item.approval.decision === "pending") {
        out.push({ runId: run.runId, approval: item.approval });
      }
    }
  }
  return out;
}

/** Token totals over every run in the conversation that reported `RunMetrics`. */
export function conversationUsage(state: ConversationState): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let runs = 0;
  let costUsdMicros = 0;
  let cacheReadTokens = 0;
  for (const run of normalizeConversationState(state).runs) {
    if (!run.metrics) continue;
    inputTokens += run.metrics.inputTokens;
    outputTokens += run.metrics.outputTokens;
    costUsdMicros += run.metrics.costUsdMicros;
    cacheReadTokens += run.metrics.cacheReadTokens;
    runs += 1;
  }
  return runs === 0 ? ZERO_USAGE : { inputTokens, outputTokens, runs, costUsdMicros, cacheReadTokens };
}

export function activeRun(state: ConversationState): RunView | null {
  const runs = normalizeConversationState(state).runs;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const r = runs[i];
    if (r && !isTerminalStatus(r.status)) return r;
  }
  return null;
}

/** Every non-terminal run (multitask may have several at once). */
export function activeRuns(state: ConversationState): RunView[] {
  return normalizeConversationState(state).runs.filter((r) => !isTerminalStatus(r.status));
}

/** Non-terminal runs in the current chat session (excludes history replay slots). */
export function activeSessionRuns(state: ConversationState): RunView[] {
  return normalizeConversationState(state).runs.filter((r) => !r.replay && !isTerminalStatus(r.status));
}

/**
 * Every run of a parallel batch, finished ones included.
 *
 * `visibleTimelineRuns` keeps these off the main timeline for the whole session,
 * so the parallel section is their only place to appear. Listing just the live
 * ones would make a branch vanish the moment it completes.
 */
export function parallelBranchRuns(state: ConversationState): RunView[] {
  const runs = normalizeConversationState(state).runs;
  const branchParents = parallelBranchParentIds(runs);
  if (branchParents.size === 0) return [];
  return runs.filter((r) => r.parentRunId !== null && branchParents.has(r.parentRunId));
}

/**
 * Parent run ids with two or more **concurrently live** branch runs (parallel multitask).
 * Sequential follow-ups share a parent one at a time and must stay on the main timeline.
 */
export function parallelBranchParentIds(runs: readonly RunView[]): Set<string> {
  const byParent = new Map<string, RunView[]>();
  for (const run of runs) {
    const parent = run.parentRunId;
    if (!parent) continue;
    const list = byParent.get(parent) ?? [];
    list.push(run);
    byParent.set(parent, list);
  }
  const out = new Set<string>();
  for (const [parent, children] of byParent) {
    if (children.length < 2) continue;
    // Without the anchor turn in the snapshot, hiding branches would leave no
    // place for their prompts (sidebar cache can briefly lack the root row).
    if (!runs.some((r) => r.runId === parent)) continue;
    const flagged = children.some((r) => r.parallel === true);
    const live = children.filter((r) => !isTerminalStatus(r.status));
    // Explicit multitask: keep the batch layout while any branch is still running.
    // Once every branch has finished, put the whole session back on the main
    // timeline so the anchor turn does not look like it vanished behind an empty
    // parallel section (StreamRun replay marks branches `replay: true`).
    if (flagged) {
      if (live.length > 0) out.add(parent);
    }
  }
  return out;
}

/**
 * Fixed main turn while parallel multitask is active: the anchor run parallel branches hang from.
 * Not user-switchable — only one main task; other runs are parallel side tasks (modal / pill).
 */
export function multitaskAnchorRunId(state: ConversationState): string | null {
  const runs = normalizeConversationState(state).runs;
  const branchParents = parallelBranchParentIds(runs);
  if (branchParents.size === 0) return null;
  for (const parentId of branchParents) {
    if (runs.some((r) => r.runId === parentId)) return parentId;
  }
  return [...branchParents][0] ?? null;
}

function parentHasSpawnSubagentTool(parent: RunView): boolean {
  return parent.items.some((item) => item.kind === "tool" && isSpawnSubagentToolName(item.toolName));
}

/**
 * 委派树的深度上限：既是嵌套上限，也兼作 `parentRunId` 成环时的递归保护。
 * 根 Run 深度 0，`[runtime].max_subagent_depth` 默认 2；留出余量避免误判。
 */
const SUBAGENT_DELEGATION_DEPTH_MAX = 8;

/** Delegated sub-agent child run — mirrored for delegate rows / modal, never a timeline turn. */
export function isDelegatedSubagentChildRun(run: RunView, runs: readonly RunView[], depth = 0): boolean {
  if (!run.parentRunId || run.parallel === true) return false;
  if (isPlanMergedChildRun(run, runs)) return false;
  const parent = runs.find((r) => r.runId === run.parentRunId);
  if (!parent) return false;
  // 嵌套委派：父 run 本身就是「委派子 run」（子代理又派了子代理）。归属由委派树决定，
  // 不能依赖父 run 的 items 里那条绑定行 —— 它是实时增量推来的，在它落地之前孙 run
  // 会被当成一条独立轮次冒到主对话时间线里，重开会话（重放）才恢复。
  if (depth < SUBAGENT_DELEGATION_DEPTH_MAX && isDelegatedSubagentChildRun(parent, runs, depth + 1)) {
    return true;
  }
  for (const item of bindSubagentsToSpawnTools(parent.items)) {
    if (item.kind === "subagent") {
      const id = item.childRunId.trim();
      if (id && id === run.runId) return true;
    }
    if (item.kind === "tool" && isSpawnSubagentToolName(item.toolName)) {
      const fromOutput = parseSpawnSubagentOutput(item.output);
      if (fromOutput === run.runId) return true;
    }
  }
  if (!parentHasSpawnSubagentTool(parent)) {
    // 并发兄弟兜底：父 run 活着时同时挂着 ≥2 条非 parallel 的活子 run。用户并行多任务
    // 一定带 parallel: true；composer 续聊一次也只能有一条新子 run —— 所以这只能是
    // spawn_subagent 的兄弟 run（委派绑定还没落到父 items 时的窗口期），不能让它们
    // 冒成主时间线上的独立轮次。
    if (isTerminalStatus(parent.status)) return false;
    const liveSiblings = runs.filter(
      (r) =>
        r.parentRunId === parent.runId &&
        r.parallel !== true &&
        !isPlanMergedChildRun(r, runs) &&
        !isTerminalStatus(r.status),
    );
    return liveSiblings.length >= 2 && liveSiblings.some((r) => r.runId === run.runId);
  }

  // Spawn in flight: child mirrored before SubagentStarted or spawn output lands.
  const spawnTools = parent.items.filter(
    (item): item is ToolItem => item.kind === "tool" && isSpawnSubagentToolName(item.toolName),
  );
  const spawnInFlight = spawnTools.some((tool) => tool.state === "running" || tool.state === "awaiting");
  if (spawnInFlight && !isTerminalStatus(parent.status)) {
    // 一个 spawn 工具只对应一个子 run：此时还没有绑定关系的子 run 必然是最早创建的那几个。
    // 用户在子代理运行期间又发的一轮也挂在同一个父 run 下（composer 的锚点就是它），但它一定
    // 晚于子 run 创建 —— 不设上限地把父下所有 run 收进来，就会把用户那一轮当成委派子 run：
    // 它被折叠出主时间线，还会被委派卡片的行号兜底选中，卡片的「结论」于是变成用户那一轮。
    const siblings = runs
      .filter(
        (r) =>
          r.parentRunId === parent.runId &&
          r.parallel !== true &&
          !isPlanMergedChildRun(r, runs),
      )
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.runId.localeCompare(b.runId))
      .slice(0, spawnTools.length);
    if (siblings.some((r) => r.runId === run.runId)) return true;
  }

  return collectSubagentWatchHints(parent).some((hint) => hint.childRunId === run.runId);
}

/** Mirrored child runs for delegate rows / modal — excludes parallel branches and plan merges. */
export function delegatedSubagentMirrorRuns(parentRunId: string, runs: readonly RunView[]): RunView[] {
  const parent = parentRunId.trim();
  if (!parent) return [];
  return runs.filter((r) => r.parentRunId === parent && isDelegatedSubagentChildRun(r, runs));
}

/** Main chat timeline: only the anchor turn stays inline; parallel branches open from the task pill / modal. */
export function visibleTimelineRuns(state: ConversationState): RunView[] {
  return visibleRunsOf(normalizeConversationState(state).runs);
}

/**
 * The turns a transcript actually renders, given the runs it holds: merged continuations, plan
 * children, delegated sub-agents, parallel branches and handoff markers are folded into the row
 * that owns them and never surface on their own.
 *
 * Exported because every consumer that addresses those rows by run id — the turn rail above all —
 * has to derive them the same way. A rail built from the raw session chain lists chips for rows
 * that are not on screen: the count is wrong, and clicking or highlighting them cannot land
 * anywhere because no element carries their run id.
 */
export function visibleRunsOf(runs: RunView[]): RunView[] {
  if (runs.length === 0) return [];
  const branchParents = parallelBranchParentIds(runs);
  return runs.filter((run) => {
    // 排队项被移除：daemon 侧落 CANCELLED，但这条 run 从未执行过（并行挂起 + 没有任何内容），
    // 不是一轮对话 —— 时间线不留痕（docs/design/parallel-queue-client-side.md 规则 2）。
    // 注意不能把 `created` 一并藏掉：刚发出的主轮次在 daemon 报 executing 之前就是 created。
    if (run.status === "cancelled" && run.parallel === true && run.items.length === 0) return false;
    if (isPlanMergedChildRun(run, runs)) return false;
    if (isContinueMergedChildRun(run, runs)) return false;
    if (isDelegatedSubagentChildRun(run, runs)) return false;
    // `RunMeta.subagent` is the daemon-derived identity; the parent has to be on screen so a
    // one-run overlay conversation (the sub-agent modal) still renders its own row.
    if (run.subagent === true && runs.some((r) => r.runId === run.parentRunId)) return false;
    // Handoff-marker runs are sub-agent children even inside the staged-replay window
    // where the parent's spawn tool row is not bound yet — they must never surface as
    // a standalone timeline turn (their prompt would render as a user bubble).
    if (isSubagentHandoffPrompt(run.prompt)) return false;
    const parent = run.parentRunId;
    if (branchParents.size > 0 && parent && branchParents.has(parent)) return false;
    return true;
  });
}

/** Non-terminal session runs shown in composer multitask chrome (excludes delegated sub-agents). */
export function activeComposerSessionRuns(state: ConversationState): RunView[] {
  const runs = normalizeConversationState(state).runs;
  return runs.filter(
    (r) => !r.replay && !isTerminalStatus(r.status) && !isDelegatedSubagentChildRun(r, runs),
  );
}

/**
 * Rows the composer's「N 个运行中」pill counts.
 *
 * Stricter than `activeComposerSessionRuns` on purpose: that one also feeds the host's
 * `isRunActive` / queue-release decisions, where a run that exists but has not started
 * (`created`) must still count. The pill claims the turn is running, so it only takes statuses
 * that mean exactly that — `executing` / `awaiting`. `created` is a placeholder (queued start, a
 * freshly seeded mirror row, or simply「状态还不知道」) and must never light it up.
 */
export function workingComposerRuns(state: ConversationState): RunView[] {
  return activeComposerSessionRuns(state).filter((r) => r.status === "executing" || r.status === "awaiting");
}

/** Parent for CreateRun when `SendOptions.parallel` is set — siblings share one anchor turn. */
export function parallelMultitaskParentId(state: ConversationState, fallbackParent: string | null): string | null {
  const runs = normalizeConversationState(state).runs;
  const live = runs.filter((r) => !r.replay && !isTerminalStatus(r.status));
  if (live.length === 0) return fallbackParent;
  const withParent = live.filter((r) => r.parentRunId);
  if (withParent.length > 0) return withParent[0]!.parentRunId;
  const oldest = live.reduce((a, b) => (a.createdAtMs <= b.createdAtMs ? a : b));
  return oldest.runId;
}

/** True when a finished run was one parallel branch and a sibling with the same parent is still live. */
export function parallelBatchStillLive(state: ConversationState, finishedRunId: string): boolean {
  const runs = normalizeConversationState(state).runs;
  const finished = runs.find((r) => r.runId === finishedRunId);
  const parent = finished?.parentRunId;
  if (!parent) return false;
  const siblings = runs.filter((r) => r.parentRunId === parent);
  if (siblings.length < 2) return false;
  return siblings.some((r) => r.runId !== finishedRunId && !isTerminalStatus(r.status));
}

const SPAWN_OUTPUT_CHILD_RE = /\[sub-agent\s+([^\s\]]+)/;

/** Parse child run id from a completed `spawn_subagent` tool output header. */
export function parseSpawnSubagentOutput(output: string): string | null {
  const m = SPAWN_OUTPUT_CHILD_RE.exec(output.trim());
  const id = m?.[1]?.trim();
  return id ? id : null;
}

function isSpawnSubagentToolItem(item: RunItem): item is ToolItem {
  return item.kind === "tool" && isSpawnSubagentToolName(item.toolName);
}

/** Hint for mirroring a delegated child run into the parent session timeline. */
export interface SubagentWatchHint {
  childRunId: string;
  task: string;
  subagentKind: string;
  /** Status the parent's card already reports for this child; `null` when only spawn output knows it. */
  status: RunStatus | null;
}

/**
 * Status to seed a mirrored child run row with.
 *
 * A card that already reports a terminal state is a fact (the child is over — opening a historical
 * session re-seeds these rows long after the fact), so it is kept. Anything else is「还不知道」and
 * must stay the `created` placeholder: asserting `executing` for it is what made the composer show
 * 「N 个运行中」 for history, and `workingComposerRuns` refuses to count `created` for the same reason.
 */
export function mirroredChildSeedStatus(cardStatus: RunStatus | null): RunStatus {
  return cardStatus !== null && isTerminalStatus(cardStatus) ? cardStatus : "created";
}

/** Collect child run ids from timeline subagent rows and spawn tool output (async handoff). */
export function collectSubagentWatchHints(run: RunView): SubagentWatchHint[] {
  const hints: SubagentWatchHint[] = [];
  const seen = new Set<string>();
  const add = (childRunId: string, task: string, subagentKind: string, status: RunStatus | null) => {
    const id = childRunId.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    hints.push({ childRunId: id, task, subagentKind, status });
  };

  for (const item of bindSubagentsToSpawnTools(run.items)) {
    if (item.kind === "subagent") {
      if (item.childRunId.trim()) add(item.childRunId, item.task, item.subagentKind, item.status);
      continue;
    }
    if (!isSpawnSubagentToolItem(item)) continue;
    const fromOutput = parseSpawnSubagentOutput(item.output);
    if (fromOutput) add(fromOutput, "", "", null);
  }
  return hints;
}

/** Bind orphan subagent rows to nearby spawn tool output when `childRunId` was lost in transit. */
export function bindSubagentsToSpawnTools(items: RunItem[]): RunItem[] {
  const usedSpawnCallIds = new Set<string>();
  return items.map((item, idx) => {
    if (item.kind !== "subagent") return item;
    const sub = item as SubagentItem;
    if (sub.childRunId.trim()) return item;

    for (let j = idx - 1; j >= 0; j--) {
      const prev = items[j]!;
      if (prev.kind === "subagent") break;
      if (!isSpawnSubagentToolItem(prev)) continue;
      if (usedSpawnCallIds.has(prev.callId)) continue;
      const childRunId = parseSpawnSubagentOutput(prev.output);
      if (!childRunId) continue;
      usedSpawnCallIds.add(prev.callId);
      return { ...sub, childRunId, id: `sub-${childRunId}` };
    }
    return item;
  });
}

/** Task label from the parent timeline's subagent card (spawn `task`, not child handoff JSON). */
export function subagentTaskFromParent(parent: ConversationState, childRunId: string): string | null {
  const hint = childRunId.trim();
  if (!hint) return null;
  for (const run of normalizeConversationState(parent).runs) {
    for (const item of bindSubagentsToSpawnTools(run.items)) {
      if (item.kind !== "subagent") continue;
      if (item.childRunId !== hint && item.id !== hint && item.id !== `sub-${hint}`) continue;
      const task = item.task.trim();
      return task || null;
    }
  }
  return null;
}

/** Apply a terminal daemon status to an overlay run when replay/stream omitted the status event. */
export function syncOverlayRunStatus(
  state: ConversationState,
  runId: string,
  status: RunStatus,
  timestampMs: number,
): ConversationState {
  if (!isTerminalStatus(status)) return state;
  const run = state.runs.find((r) => r.runId === runId);
  if (!run || isTerminalStatus(run.status)) return state;
  return reduceConversation(state, {
    type: "runEvent",
    runId,
    event: { kind: "status", status, seq: run.lastSeq + 1, timestampMs },
  });
}

/** Resolve a subagent child run id from the parent timeline (card id, bound id, or spawn output). */
export function resolveSubagentChildRunId(parent: ConversationState, hint: string): string | null {
  const needle = hint.trim();
  if (!needle) return null;
  for (const run of normalizeConversationState(parent).runs) {
    for (const item of bindSubagentsToSpawnTools(run.items)) {
      if (item.kind !== "subagent") continue;
      if (item.childRunId === needle || item.id === needle || item.id === `sub-${needle}`) {
        return item.childRunId.trim() || null;
      }
    }
  }
  return null;
}

/** Child run mirrored on the parent session (watchSubagent); carries the inline delegate stream. */
export function mirroredSubagentRun(parent: ConversationState, childRunId: string): RunView | undefined {
  const hint = childRunId.trim();
  if (!hint) return undefined;
  return normalizeConversationState(parent).runs.find((r) => r.runId === hint);
}

/** Merge daemon run metadata with any cached child timeline before opening the overlay modal. */
export function prepareSubagentOverlayAfterSummary(
  parent: ConversationState,
  priorOverlay: ConversationState | null,
  meta: RunMeta,
  status: RunStatus,
  childRunHint: string,
): ConversationState {
  let skeleton = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: meta });
  if (isTerminalStatus(status)) {
    skeleton = syncOverlayRunStatus(skeleton, meta.runId, status, Date.now());
  }

  const caches: ConversationState[] = [];
  const mirrored = mirroredSubagentRun(parent, childRunHint);
  if (mirrored && mirrored.items.length > 0) {
    caches.push({ runs: [{ ...mirrored, runId: meta.runId }] });
  }
  const priorRun = priorOverlay?.runs[0];
  // Only reuse the prior overlay when it is actually THIS run's timeline. The overlay modal can
  // stay open while the user switches cards: re-labeling another child's items onto this run
  // would bootstrap foreign content with a foreign watermark — items that never belonged here
  // plus a `lastSeq` that makes the resumed stream skip real events (permanent holes).
  const priorSameRun =
    !!priorRun &&
    priorRun.items.length > 0 &&
    (priorRun.runId === meta.runId ||
      priorRun.runId === childRunHint ||
      priorRun.runId === childRunHint.trim());
  if (priorRun && priorSameRun) {
    caches.push({ runs: [{ ...priorRun, runId: meta.runId }] });
  }

  let conversation = skeleton;
  for (const cache of caches) {
    conversation = bootstrapFromUntrustedCache(conversation, cache);
  }
  return conversation;
}

/** Build a one-run overlay conversation from the parent timeline's subagent card (instant modal shell). */
export function seedSubagentOverlayConversation(parent: ConversationState, childRunId: string): ConversationState | null {
  const hint = childRunId.trim();
  if (!hint) return null;

  const mirrored = mirroredSubagentRun(parent, hint);
  if (mirrored) {
    return { runs: [{ ...mirrored, replay: isTerminalStatus(mirrored.status) }] };
  }

  for (const run of normalizeConversationState(parent).runs) {
    for (const item of bindSubagentsToSpawnTools(run.items)) {
      if (item.kind !== "subagent") continue;
      if (item.childRunId !== hint && item.id !== hint && item.id !== `sub-${hint}`) continue;
      const resolvedId = item.childRunId.trim() || hint;
      const parentTask = item.task.trim();
      const meta: RunMeta = {
        runId: resolvedId,
        prompt: parentTask ? subtaskModalPrompt(parentTask) : item.task,
        parentRunId: run.runId,
        subagent: true,
        mode: run.mode,
        modelId: run.modelId,
        explicitPaths: [],
        openFilesCount: 0,
        selection: null,
        createdAtMs: run.createdAtMs,
        replay: isTerminalStatus(item.status),
      };
      const ts = run.createdAtMs;
      let conv = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: meta });
      if (isTerminalStatus(item.status)) {
        conv = reduceConversation(conv, {
          type: "runEvent",
          runId: resolvedId,
          event: { kind: "status", status: item.status, seq: 1, timestampMs: ts },
        });
      }
      return conv;
    }
  }
  return null;
}
