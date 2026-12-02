// Rebuild a session timeline from the daemon's append-only event log.
//
// This is the ONLY place allowed to construct a `ConversationState` for an existing
// session. It is the Laji equivalent of Codex `RolloutRecorder::get_rollout_history`:
// the daemon `run_events` rows are replayed from `after_event_seq = 0`, and nothing is
// merged in from any cache. Callers that want a fast first paint use the disk cache to
// fill a `loading` frame, which this loader's result then replaces wholesale.
//
// What `load` returns is the session *skeleton*: one timeline row per turn, built from the
// daemon's own `RunSummary` rows. Item content is deliberately not fetched here. Every run in
// the chain — finished or still executing — comes back in `streamRunIds`, and the caller opens
// `StreamRun(runId, after_event_seq = 0)` for each. The daemon answers that with the persisted
// `run_events` history first and live events after, so both flow through one append path.
//
// One consumer, one append path, no branch on run status. That is what makes the original bug
// unreachable: a run that already had rows (painted from disk cache) used to count as "already
// replayed" and its `StreamRun` was skipped, which silently promoted the cache to display truth.
//
// It also means opening a session never blocks on a stream terminating — no idle timeout, no
// "has history ended?" guess. `ready` asserts the session *structure* came from the daemon,
// which `readyFrame` verifies; item content appends as it arrives.

import type { DaemonClient } from "@laji/client-core/daemon/client";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { isTerminalStatus, runStatusFromProto } from "@laji/client-core/shared/events";
import type { ConversationState, RunMeta } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import type { RunSummaryProto } from "@laji/client-core/shared/protocol";
import { normalizeConversationState, reduceConversation } from "@laji/client-core/shared/reducer";
import { isSubagentKind, modeFromProto, modelIdFromProto } from "@laji/client-core/shared/summary";

import { collectSessionChain, resolveSessionRoot, toRunListEntry } from "../../shared/run-list";

export interface SessionLoadResult {
  /** Root turn of the session that was actually resolved (may differ from the anchor). */
  sessionRootRunId: string;
  workspaceRoot: string;
  /** One row per turn, from daemon `RunSummary` rows only. Items arrive via `streamRunIds`. */
  conversation: ConversationState;
  /** Anchor for the next `CreateRun`: newest finished turn, or null while one is running. */
  parentRunId: string | null;
  /** Every run in the chain; the caller opens `StreamRun(runId, 0)` for each. */
  streamRunIds: string[];
  chain: RunSummaryProto[];
}

export class SessionNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`run ${runId} not found`);
    this.name = "SessionNotFoundError";
  }
}

export class SessionLoader {
  constructor(private readonly log: Logger) {}

  /**
   * Resolve the session that owns `anchorRunId` and rebuild its timeline from `run_events`.
   * Throws `SessionNotFoundError` when the daemon has no record — callers must surface an
   * error frame rather than silently falling back to a cached projection.
   */
  async load(client: DaemonClient, anchorRunId: string): Promise<SessionLoadResult> {
    const chain = await this.resolveChain(client, anchorRunId);
    if (chain.length === 0) throw new SessionNotFoundError(anchorRunId);

    const sessionRootRunId = chain[0]!.run_id;
    const workspaceRoot = chain[0]!.workspace_root;

    let conversation = EMPTY_CONVERSATION;
    for (const summary of chain) {
      // 排队中的 run（`created`，还没开始执行）不是一轮对话：把它当轮次种进时间线，用户会
      // 以为这条任务已经跑了（它甚至可能永远不会开跑）。它只属于排队列表，由调用方按
      // `chain` 注册成排队行；真正开跑时再经 orphan 事件补成时间线行。
      if (runStatusFromProto(summary.status) === "created") continue;
      // Seed the daemon's status with the row. A finished turn must not read as running while its
      // events replay, or the composer stays blocked on "a run is still in progress".
      conversation = reduceConversation(conversation, {
        type: "runCreated",
        run: runMetaFromSummary(summary),
        status: runStatusFromProto(summary.status),
      });
    }

    return {
      sessionRootRunId,
      workspaceRoot,
      conversation: normalizeConversationState(conversation),
      parentRunId: newestFinishedRunId(chain),
      streamRunIds: chain.map((s) => s.run_id),
      chain,
    };
  }

  /** Session chain (root turn first) for any run in it, including sub-agent children. */
  private async resolveChain(client: DaemonClient, anchorRunId: string): Promise<RunSummaryProto[]> {
    // 不设窗口：会话链必须是完整的，长会话的前几轮不能被任何取数窗口挤出列表。
    const all = await client.listRuns(0, false, true);
    const entries = all.map(toRunListEntry);
    const byId = new Map(entries.map((r) => [r.runId, r]));
    const anchor = byId.get(anchorRunId);
    // Sub-agent runs are excluded from ListRuns by default; GetRun still resolves them.
    if (!anchor) {
      const fetched = await client.getRun(anchorRunId);
      return fetched ? [fetched] : [];
    }

    const sessionRoot = resolveSessionRoot(anchor.runId, anchor.parentRunId, byId);
    const bySummaryId = new Map(all.map((r) => [r.run_id, r]));
    const chain = collectSessionChain(sessionRoot, entries)
      .map((e) => bySummaryId.get(e.runId))
      .filter((r): r is RunSummaryProto => r !== undefined);

    if (chain.some((r) => r.run_id === sessionRoot)) return chain;

    // ListRuns can page the root turn out from under a long session; fetch it directly so
    // the timeline is never returned without the turn the sidebar row points at.
    const rootSummary = bySummaryId.get(sessionRoot) ?? (await client.getRun(sessionRoot));
    if (rootSummary) return [rootSummary, ...chain.filter((r) => r.run_id !== sessionRoot)];
    return chain;
  }

}

/** Timeline row metadata from a daemon `RunSummary`; `replay` marks pre-existing turns. */
export function runMetaFromSummary(summary: RunSummaryProto): RunMeta {
  const status = runStatusFromProto(summary.status);
  return {
    runId: summary.run_id,
    prompt: summary.user_prompt,
    parentRunId: summary.parent_run_id || null,
    subagent: isSubagentKind(summary.kind),
    mode: modeFromProto(summary.approval_mode),
    modelId: modelIdFromProto(summary.model),
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: Number(summary.created_at_ms) || Date.now(),
    replay: isTerminalStatus(status),
    ...(summary.schedule_job_id?.trim()
      ? { scheduleJobId: summary.schedule_job_id.trim() }
      : {}),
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
