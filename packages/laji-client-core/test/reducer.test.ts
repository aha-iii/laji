import { describe, expect, it } from "vitest";

import { normalizeRunEvent } from "../src/shared/events";
import type { RunEvent, RunEventBody } from "../src/shared/events";
import type { CheckpointRestoredItem, FilesChangedItem, RunMeta, RunView, ToolItem, ConversationState } from "../src/shared/model";
import { EMPTY_CONVERSATION } from "../src/shared/model";
import {
  activeRun,
  applyRunEvent,
  bindSubagentsToSpawnTools,
  collectSubagentWatchHints,
  conversationUsage,
  createRunView,
  conversationSameSession,
  bootstrapFromUntrustedCache,
  mirroredChildSeedStatus,
  normalizeConversationState,
  parallelBatchStillLive,
  parallelBranchParentIds,
  parallelBranchRuns,
  multitaskAnchorRunId,
  parallelMultitaskParentId,
  pendingApprovals,
  pendingQuestions,
  lastRestoredFromItems,
  restoreStateKey,
  rollupRunChanges,
  reduceConversation,
  resolveSubagentChildRunId,
  prepareSubagentOverlayAfterSummary,
  seedSubagentOverlayConversation,
  visibleTimelineRuns,
  workingComposerRuns,
  changedFilePathsForRuns,
  isDelegatedSubagentChildRun,
} from "../src/shared/reducer";
import type { RunEventProto } from "../src/shared/protocol";

const META: RunMeta = {
  runId: "run-1",
  prompt: "do it",
  parentRunId: null,
  mode: "ask",
  modelId: "",
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 1000,
  replay: false,
};

let seq = 0;
function ev<E extends RunEventBody>(e: E): Pick<RunEvent, "seq" | "timestampMs"> & E {
  seq += 1;
  return { seq, timestampMs: 1000 + seq, ...e };
}

/** `RunMetrics` body with the gateway fields at their proto3 defaults (older daemon). */
function metrics(inputTokens: number, outputTokens: number, toolCalls: number, wallMs: number, extra: Partial<Extract<RunEvent, { kind: "metrics" }>> = {}) {
  return { kind: "metrics" as const, inputTokens, outputTokens, toolCalls, wallMs, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "", modelCalls: 0, ...extra };
}

function play(events: RunEvent[]) {
  let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META });
  for (const e of events) {
    state = reduceConversation(state, { type: "runEvent", runId: "run-1", event: e });
  }
  return state;
}

describe("normalizeRunEvent", () => {
  it("maps proto-loader shapes (string longs / enum names / oneof name)", () => {
    const raw: RunEventProto = {
      run_id: "r",
      event_seq: "7",
      timestamp_ms: "1700000000000",
      payload: "status_changed",
      status_changed: { status: "RUN_STATUS_AWAITING_APPROVAL" },
    };
    expect(normalizeRunEvent(raw)).toEqual({ seq: 7, timestampMs: 1700000000000, kind: "status", status: "awaiting" });
  });

  it("detects the payload member when `payload` is absent", () => {
    const delta: RunEventProto = { run_id: "r", event_seq: "1", timestamp_ms: "0", assistant_delta: { text_delta: "x" } };
    expect(normalizeRunEvent(delta)).toMatchObject({ kind: "delta", text: "x" });
  });

  it("keeps payload members from newer daemons as generic `unknown` events", () => {
    // oneof name reported by proto-loader + the decoded member (e.g. a checkpoint event on tag 18/19).
    const named: RunEventProto = {
      run_id: "r",
      event_seq: "2",
      timestamp_ms: "5",
      payload: "checkpoint_created",
      checkpoint_created: { checkpoint_id: "cp-1", file_count: 2 },
    };
    const ev = normalizeRunEvent(named);
    expect(ev).toMatchObject({ kind: "unknown", seq: 2, timestampMs: 5, payloadName: "checkpoint_created" });
    expect(JSON.parse((ev as { detailJson: string }).detailJson)).toEqual({ checkpoint_id: "cp-1", file_count: 2 });

    // No `payload` hint: any populated non-envelope field counts.
    const bare: RunEventProto = { run_id: "r", event_seq: "3", timestamp_ms: "0", index_progress: { done: 4, total: 9 } };
    expect(normalizeRunEvent(bare)).toMatchObject({ kind: "unknown", payloadName: "index_progress" });

    // `payload` names a member whose body was not decoded: still an unknown event, empty detail.
    const nameOnly = { run_id: "r", event_seq: "4", timestamp_ms: "0", payload: "future_thing" } as RunEventProto;
    expect(normalizeRunEvent(nameOnly)).toMatchObject({ kind: "unknown", payloadName: "future_thing", detailJson: "" });

    // Nothing populated at all → nothing to render.
    expect(normalizeRunEvent({ run_id: "r", event_seq: "5", timestamp_ms: "0" })).toBeNull();

    const routed: RunEventProto = {
      run_id: "r",
      event_seq: "3",
      timestamp_ms: "0",
      payload: "intent_routed",
      intent_routed: {
        requested_surface: "auto",
        effective_surface: "chat",
        intent: "off_repo",
        tier: 2,
        reasons: ["rule_arithmetic"],
        suppress_repo_tools: true,
      },
    };
    expect(normalizeRunEvent(routed)).toMatchObject({
      kind: "intentRouted",
      seq: 3,
      intent: "off_repo",
      effectiveSurface: "chat",
    });
  });

  it.each([3, "BUDGET_LIMIT_KIND_WALL_CLOCK"] as const)("keeps wall-clock budgets distinct (%s)", (limitKind) => {
    expect(normalizeRunEvent({
      run_id: "r",
      event_seq: "10",
      timestamp_ms: "100",
      budget_limit_reached: { tool_calls_used: 60, max_tool_calls: 60, limit_kind: limitKind },
    })).toEqual({ kind: "budgetLimit", seq: 10, timestampMs: 100, used: 60, max: 60, limitKind: "wall" });
  });

  it("intent_routed advances lastSeq and adds an inspector timeline item", () => {
    let conv = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META });
    conv = reduceConversation(conv, {
      type: "runEvent",
      runId: META.runId,
      event: { kind: "delta", seq: 1, timestampMs: 1, text: "hi" },
    });
    conv = reduceConversation(conv, {
      type: "runEvent",
      runId: META.runId,
      event: {
        kind: "intentRouted",
        seq: 3,
        timestampMs: 3,
        requestedSurface: "auto",
        effectiveSurface: "chat",
        intent: "off_repo",
        tier: 2,
        reasons: ["rule_arithmetic"],
        suppressRepoTools: true,
      },
    });
    const run = conv.runs.find((r) => r.runId === META.runId)!;
    expect(run.lastSeq).toBe(3);
    expect(run.items.some((i) => i.kind === "intentRouted")).toBe(true);
  });

  it("maps RunMetrics gateway fields (cost / cache / profile) and ModelFallback (tag 27)", () => {
    const m: RunEventProto = {
      run_id: "r",
      event_seq: "3",
      timestamp_ms: "0",
      payload: "metrics",
      metrics: { input_tokens: 10, output_tokens: 4, tool_calls: 1, wall_ms: 20, cost_usd_micros: "2500", cache_read_tokens: 6, cached: true, profile: "fast", model_calls: 2 },
    };
    expect(normalizeRunEvent(m)).toEqual({
      seq: 3,
      timestampMs: 0,
      kind: "metrics",
      inputTokens: 10,
      outputTokens: 4,
      toolCalls: 1,
      wallMs: 20,
      costUsdMicros: 2500,
      cacheReadTokens: 6,
      cached: true,
      profile: "fast",
      modelCalls: 2,
    });
    // Older daemon: the new fields are absent and decode to proto3 defaults.
    const old: RunEventProto = { run_id: "r", event_seq: "4", timestamp_ms: "0", payload: "metrics", metrics: { input_tokens: 1, output_tokens: 1, tool_calls: 0, wall_ms: 1 } };
    expect(normalizeRunEvent(old)).toMatchObject({ kind: "metrics", costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "", modelCalls: 0 });

    const fb: RunEventProto = {
      run_id: "r",
      event_seq: "5",
      timestamp_ms: "0",
      payload: "model_fallback",
      model_fallback: { from_profile: "default", to_profile: "backup", reason: "http 429", from_model: "openai_compatible/gpt-4o", to_model: "anthropic/claude" },
    };
    expect(normalizeRunEvent(fb)).toEqual({
      seq: 5,
      timestampMs: 0,
      kind: "modelFallback",
      fromProfile: "default",
      toProfile: "backup",
      reason: "http 429",
      fromModel: "openai_compatible/gpt-4o",
      toModel: "anthropic/claude",
    });
    const state = play([ev({ kind: "modelFallback", fromProfile: "default", toProfile: "backup", reason: "http 429", fromModel: "a/b", toModel: "c/d" })]);
    expect(state.runs[0]!.items).toEqual([{ kind: "modelFallback", id: "mf-1", fromProfile: "default", toProfile: "backup", fromModel: "a/b", toModel: "c/d", reason: "http 429" }]);
    expect(state.runs[0]!.modelId).toBe("c/d");
  });

  it("maps FilesChanged (tag 17) and ContextCompacted (tag 20)", () => {
    const fc: RunEventProto = {
      run_id: "r",
      event_seq: "7",
      timestamp_ms: "0",
      payload: "files_changed",
      files_changed: {
        checkpoint_id: "cp-9",
        is_summary: true,
        files: [
          { path: "src/a.rs", kind: "FILE_CHANGE_KIND_MODIFIED", added_lines: 3, removed_lines: 1, previous_path: "" },
          { path: "src/b.rs", kind: "FILE_CHANGE_KIND_RENAMED", added_lines: 0, removed_lines: 0, previous_path: "src/old.rs" },
        ],
      },
    };
    expect(normalizeRunEvent(fc)).toEqual({
      seq: 7,
      timestampMs: 0,
      kind: "filesChanged",
      checkpointId: "cp-9",
      isSummary: true,
      files: [
        { path: "src/a.rs", kind: "modified", addedLines: 3, removedLines: 1, previousPath: "" },
        { path: "src/b.rs", kind: "renamed", addedLines: 0, removedLines: 0, previousPath: "src/old.rs" },
      ],
    });
    const cc: RunEventProto = {
      run_id: "r",
      event_seq: "8",
      timestamp_ms: "0",
      context_compacted: { before_tokens: 9000, after_tokens: 3000, messages_before: 40, messages_after: 12, summarized_by_model: true },
    };
    expect(normalizeRunEvent(cc)).toMatchObject({ kind: "contextCompacted", beforeTokens: 9000, afterTokens: 3000, messagesBefore: 40, messagesAfter: 12, summarizedByModel: true });
  });

  it("splits AssistantDelta by kind and maps CheckpointRestored (tag 21)", () => {
    const text: RunEventProto = { run_id: "r", event_seq: "1", timestamp_ms: "0", assistant_delta: { text_delta: "a", kind: "DELTA_KIND_TEXT" } };
    expect(normalizeRunEvent(text)).toMatchObject({ kind: "delta", text: "a" });
    const legacy: RunEventProto = { run_id: "r", event_seq: "1", timestamp_ms: "0", assistant_delta: { text_delta: "a" } };
    expect(normalizeRunEvent(legacy)).toMatchObject({ kind: "delta", text: "a" });
    const thinking: RunEventProto = { run_id: "r", event_seq: "2", timestamp_ms: "0", assistant_delta: { text_delta: "hmm", kind: "DELTA_KIND_REASONING" } };
    expect(normalizeRunEvent(thinking)).toEqual({ seq: 2, timestampMs: 0, kind: "reasoning", text: "hmm" });
    expect(normalizeRunEvent({ ...thinking, assistant_delta: { text_delta: "hmm", kind: 1 } })).toMatchObject({ kind: "reasoning" });

    const restored: RunEventProto = {
      run_id: "r",
      event_seq: "12",
      timestamp_ms: "3",
      payload: "checkpoint_restored",
      checkpoint_restored: { checkpoint_id: "cp", undo_checkpoint_id: "undo", restored: 2, deleted: 1, skipped: 0, failed: 0 },
    };
    expect(normalizeRunEvent(restored)).toEqual({
      seq: 12,
      timestampMs: 3,
      kind: "checkpointRestored",
      checkpointId: "cp",
      undoCheckpointId: "undo",
      restored: 2,
      deleted: 1,
      skipped: 0,
      failed: 0,
    });
  });

  it("truncates oversized unknown payloads", () => {
    const big = { run_id: "r", event_seq: "6", timestamp_ms: "0", blob: { text: "x".repeat(10_000) } } as RunEventProto;
    const ev = normalizeRunEvent(big) as { detailJson: string };
    expect(ev.detailJson.length).toBeLessThan(4_200);
    expect(ev.detailJson).toMatch(/more characters\)$/);
  });
});

describe("reduceConversation", () => {
  it("merges consecutive deltas into one assistant item and splits around tools", () => {
    seq = 0;
    const state = play([
      ev({ kind: "status", status: "executing" }),
      ev({ kind: "delta", text: "Hel" }),
      ev({ kind: "delta", text: "lo" }),
      ev({ kind: "toolStarted", callId: "c1", toolName: "builtin:read_file", argumentsJson: '{"path":"a"}', preview: "", intent: "" }),
      ev({ kind: "toolFinished", callId: "c1", ok: true, output: "1|x", outputBytes: 3, durationMs: 12 }),
      ev({ kind: "delta", text: "Done" }),
    ]);
    const run = state.runs[0]!;
    expect(run.items.map((i) => i.kind)).toEqual(["assistant", "tool", "assistant"]);
    expect((run.items[0] as { text: string }).text).toBe("Hello");
    const tool = run.items[1] as ToolItem;
    expect(tool.state).toBe("ok");
    expect(tool.output).toBe("1|x");
    expect(tool.durationMs).toBe(12);
    expect(run.status).toBe("executing");
    expect(activeRun(state)?.runId).toBe("run-1");
  });

  it("attaches approvals to the tool card, tracks decisions and infers from outcome on replay", () => {
    seq = 0;
    let state = play([
      ev({ kind: "toolStarted", callId: "c1", toolName: "builtin:run_terminal", argumentsJson: '{"command":"rm x"}', preview: "", intent: "" }),
      ev({ kind: "approval", callId: "c1", toolName: "builtin:run_terminal", argumentsJson: '{"command":"rm x"}', reason: "not allow-listed", preview: "" }),
      ev({ kind: "status", status: "awaiting" }),
    ]);
    let tool = state.runs[0]!.items[0] as ToolItem;
    expect(tool.state).toBe("awaiting");
    expect(tool.approval?.decision).toBe("pending");
    expect(pendingApprovals(state)).toHaveLength(1);
    expect(state.runs[0]!.status).toBe("awaiting");

    state = reduceConversation(state, { type: "approvalDecided", runId: "run-1", callId: "c1", decision: "allowed", source: "panel" });
    tool = state.runs[0]!.items[0] as ToolItem;
    expect(tool.approval?.decision).toBe("allowed");
    expect(tool.approval?.decidedBy).toBe("panel");
    expect(tool.state).toBe("running");
    expect(state.runs[0]!.status).toBe("executing");
    expect(pendingApprovals(state)).toHaveLength(0);

    // Replay path: no local decision, tool finishes with ok=false → inferred denial.
    seq = 0;
    const replayed = play([
      ev({ kind: "toolStarted", callId: "c2", toolName: "builtin:write_file", argumentsJson: "{}", preview: "", intent: "" }),
      ev({ kind: "approval", callId: "c2", toolName: "builtin:write_file", argumentsJson: "{}", reason: "r", preview: "@@ -1 +1 @@\n-a\n+b" }),
      ev({ kind: "toolFinished", callId: "c2", ok: false, output: "declined by user", outputBytes: 16, durationMs: 0 }),
    ]);
    const t2 = replayed.runs[0]!.items[0] as ToolItem;
    expect(t2.state).toBe("failed");
    expect(t2.approval?.decision).toBe("denied");
    expect(t2.approval?.decidedBy).toBe("daemon");
  });

  it("records metrics, errors and terminal status; closes open tools on termination", () => {
    seq = 0;
    const state = play([
      ev({ kind: "toolStarted", callId: "c1", toolName: "builtin:run_terminal", argumentsJson: "{}", preview: "", intent: "" }),
      ev({ kind: "error", code: "model_error", message: "401" }),
      ev(metrics(10, 5, 1, 1234)),
      ev({ kind: "status", status: "failed" }),
    ]);
    const run = state.runs[0]!;
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "model_error", message: "401" });
    expect(run.metrics).toEqual({ inputTokens: 10, outputTokens: 5, toolCalls: 1, wallMs: 1234, costUsdMicros: 0, cacheReadTokens: 0, cached: false, profile: "", modelCalls: 0 });
    expect(run.endedAtMs).toBeGreaterThan(0);
    expect((run.items[0] as ToolItem).state).toBe("failed");
    expect(run.items.some((i) => i.kind === "error")).toBe(true);
    expect(activeRun(state)).toBeNull();
  });

  it("ignores duplicate sequence numbers (replay/live overlap)", () => {
    seq = 0;
    const first = ev({ kind: "delta", text: "a" });
    const state = play([first, { ...first }, ev({ kind: "delta", text: "b" })]);
    expect((state.runs[0]!.items[0] as { text: string }).text).toBe("ab");
  });

  it("runPrepareReplay clears local projection for daemon replay", () => {
    seq = 0;
    const running = play([
      ev({ kind: "status", status: "executing" }),
      ev({ kind: "delta", text: "partial" }),
    ]);
    const broken = reduceConversation(running, { type: "streamEnded", runId: "run-1", error: "reset" });
    const replay = reduceConversation(broken, { type: "runPrepareReplay", runId: "run-1", status: "executing" });
    expect(replay.runs[0]!.status).toBe("executing");
    expect(replay.runs[0]!.items).toEqual([]);
    expect(replay.runs[0]!.lastSeq).toBe(0);
    expect(replay.runs[0]!.streamError).toBeNull();
  });

  it("marks a run failed when the stream ends before a terminal status, but not after", () => {
    seq = 0;
    const running = play([ev({ kind: "status", status: "executing" })]);
    const broken = reduceConversation(running, { type: "streamEnded", runId: "run-1", error: "connection reset" });
    expect(broken.runs[0]!.status).toBe("failed");
    expect(broken.runs[0]!.streamError).toBe("connection reset");

    seq = 0;
    const done = play([ev({ kind: "status", status: "completed" })]);
    const after = reduceConversation(done, { type: "streamEnded", runId: "run-1", error: null });
    expect(after).toBe(done);
  });

  it("projects stream health without moving the run's status", () => {
    seq = 0;
    const running = play([ev({ kind: "status", status: "executing" })]);
    const retrying = reduceConversation(running, {
      type: "streamState",
      runId: "run-1",
      state: "reconnecting",
      attempt: 2,
      max: 3,
    });
    expect(retrying.runs[0]!.streamState).toBe("reconnecting");
    expect(retrying.runs[0]!.streamAttempt).toBe(2);
    // 重连中的 run 仍然在跑：把它标成 failed 会让一次抖动读成会话已死。
    expect(retrying.runs[0]!.status).toBe("executing");

    // 同一状态重复推送不重建投影（避免 React 每次都换成新对象）。
    const again = reduceConversation(retrying, {
      type: "streamState",
      runId: "run-1",
      state: "reconnecting",
      attempt: 2,
      max: 3,
    });
    expect(again).toBe(retrying);

    const resumed = reduceConversation(retrying, { type: "streamState", runId: "run-1", state: null });
    expect(resumed.runs[0]!.streamState).toBeNull();
    expect(resumed.runs[0]!.streamAttempt).toBeNull();

    // 已经终态的 run 不再挂「正在重连」。
    seq = 0;
    const done = play([ev({ kind: "status", status: "completed" })]);
    const late = reduceConversation(done, { type: "streamState", runId: "run-1", state: "reconnecting", attempt: 1, max: 3 });
    expect(late).toBe(done);
  });

  it("accepts a late terminal status event with a high sequence (local cancel sync)", () => {
    seq = 0;
    const running = play([ev({ kind: "status", status: "executing" })]);
    const cancelled = reduceConversation(running, {
      type: "runEvent",
      runId: "run-1",
      event: { kind: "status", status: "cancelled", seq: running.runs[0]!.lastSeq + 1_000_000, timestampMs: 9999 },
    });
    expect(cancelled.runs[0]!.status).toBe("cancelled");
    expect(cancelled.runs[0]!.endedAtMs).toBe(9999);
  });

  it("renders unknown events as generic items without disturbing the run", () => {
    seq = 0;
    const state = play([
      ev({ kind: "status", status: "executing" }),
      ev({ kind: "unknown", payloadName: "checkpoint_created", detailJson: '{"checkpoint_id":"cp"}' }),
      ev({ kind: "delta", text: "ok" }),
      ev({ kind: "status", status: "completed" }),
    ]);
    const run = state.runs[0]!;
    expect(run.items.map((i) => i.kind)).toEqual(["event", "assistant"]);
    expect(run.items[0]).toMatchObject({ kind: "event", payloadName: "checkpoint_created", detailJson: '{"checkpoint_id":"cp"}' });
    expect(run.status).toBe("completed");
  });

  it("keeps per-call FilesChanged in the timeline and lifts the summary to run.changes", () => {
    seq = 0;
    const file = { path: "a.rs", kind: "modified" as const, addedLines: 1, removedLines: 0, previousPath: "" };
    const state = play([
      ev({ kind: "toolStarted", callId: "c1", toolName: "builtin:write_file", argumentsJson: "{}", preview: "", intent: "" }),
      ev({ kind: "toolFinished", callId: "c1", ok: true, output: "", outputBytes: 0, durationMs: 1 }),
      ev({ kind: "filesChanged", checkpointId: "cp-1", files: [file], isSummary: false }),
      ev({ kind: "contextCompacted", beforeTokens: 10, afterTokens: 5, messagesBefore: 4, messagesAfter: 2, summarizedByModel: false, prunedChars: 0, collapsedReads: 0, cacheAwareSummary: false, compactionId: "", strippedImages: 0, downsampledImages: 0, omittedImagePaths: [] }),
      ev({ kind: "filesChanged", checkpointId: "cp-1", files: [{ ...file, addedLines: 2 }], isSummary: true }),
      ev({ kind: "status", status: "completed" }),
    ]);
    const run = state.runs[0]!;
    expect(run.items.map((i) => i.kind)).toEqual(["tool", "filesChanged", "contextCompacted"]);
    expect(run.changes).toEqual({ checkpointId: "cp-1", files: [{ ...file, addedLines: 2 }] });
  });

  it("merges reasoning deltas into a separate block that never joins the answer text", () => {
    seq = 0;
    const state = play([
      ev({ kind: "reasoning", text: "let me " }),
      ev({ kind: "reasoning", text: "think" }),
      ev({ kind: "delta", text: "Answer" }),
      ev({ kind: "reasoning", text: "more" }),
      ev({ kind: "status", status: "completed" }),
    ]);
    const run = state.runs[0]!;
    expect(run.items.map((i) => i.kind)).toEqual(["reasoning", "assistant", "reasoning"]);
    expect((run.items[0] as { text: string }).text).toBe("let me think");
    expect((run.items[1] as { text: string }).text).toBe("Answer");
  });

  it("records CheckpointRestored after the terminal status and keeps the summary card in sync", () => {
    seq = 0;
    const file = { path: "a.rs", kind: "modified" as const, addedLines: 1, removedLines: 0, previousPath: "" };
    let state = play([
      ev({ kind: "filesChanged", checkpointId: "cp-1", files: [file], isSummary: true }),
      ev({ kind: "status", status: "completed" }),
      ev({ kind: "checkpointRestored", checkpointId: "cp-1", undoCheckpointId: "undo-1", restored: 1, deleted: 0, skipped: 0, failed: 0 }),
    ]);
    let run = state.runs[0]!;
    expect(run.status).toBe("completed");
    expect(run.restored).toEqual({ checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 0 });
    expect(run.items.map((i) => i.kind)).toEqual(["checkpointRestored"]);

    // Synthesised from the RestoreCheckpoint response (seq 0 bypasses de-duplication): undoing the restore.
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 0, timestampMs: 0, kind: "checkpointRestored", checkpointId: "undo-1", undoCheckpointId: "undo-2", restored: 1, deleted: 0, skipped: 0, failed: 1 },
    });
    run = state.runs[0]!;
    expect(run.restored).toEqual({ checkpointId: "undo-1", undoCheckpointId: "undo-2", failed: 1 });
    expect(run.items).toHaveLength(2);
  });

  it("merges the daemon's stored CheckpointRestored with the host's synthesised copy", () => {
    // One restore has two producers: the run log (real seq) and the RestoreCheckpoint response
    // (`seq: 0`, exempt from the idempotence gate). Both must land on one row — showing two
    // identical notes for a single click was the reported bug.
    seq = 0;
    let state = play([
      ev({
        kind: "filesChanged",
        checkpointId: "cp-1",
        files: [{ path: "a.rs", kind: "created" as const, addedLines: 1, removedLines: 0, previousPath: "" }],
        isSummary: true,
      }),
      ev({ kind: "status", status: "completed" }),
    ]);
    // The run log's copy lands after the terminal status and carries the highest seq.
    const stored = ev({
      kind: "checkpointRestored",
      checkpointId: "cp-1",
      undoCheckpointId: "undo-1",
      restored: 0,
      deleted: 1,
      skipped: 0,
      failed: 0,
    });
    state = reduceConversation(state, { type: "runEvent", runId: "run-1", event: stored });
    expect(state.runs[0]!.items.filter((i) => i.kind === "checkpointRestored")).toHaveLength(1);

    // The synthesised copy repeats the same pair, and may carry the counts the host counted itself.
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { ...stored, seq: 0, restored: 0, deleted: 1, failed: 1 },
    });
    const rows = state.runs[0]!.items.filter((i) => i.kind === "checkpointRestored");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: `cr-${stored.seq}`, checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 1 });
    expect(state.runs[0]!.restored).toEqual({ checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 1 });

    // A later, different restore is a new fact and still gets its own row.
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 0, timestampMs: 0, kind: "checkpointRestored", checkpointId: "undo-1", undoCheckpointId: "undo-2", restored: 1, deleted: 0, skipped: 0, failed: 0 },
    });
    expect(state.runs[0]!.items.filter((i) => i.kind === "checkpointRestored")).toHaveLength(2);
  });

  it("asks the host about existence for runs whose summary never arrived", () => {
    const run = {
      ...createRunView({ ...META, runId: "run-1" }),
      status: "completed" as const,
      changes: null,
      items: [
        {
          kind: "filesChanged",
          id: "fc-1",
          checkpointId: "cp-1",
          files: [
            { path: "new.md", kind: "created" as const, addedLines: 1, removedLines: 0, previousPath: "" },
            { path: "gone.md", kind: "deleted" as const, addedLines: 0, removedLines: 2, previousPath: "" },
          ],
          isSummary: false,
        } satisfies FilesChangedItem,
      ],
    };
    // 删除行不查：对它们而言「文件不在」正是这一行的含义。
    expect(changedFilePathsForRuns([run])).toEqual(["new.md"]);
    expect(changedFilePathsForRuns([{ ...run, items: [] }])).toEqual([]);
  });

  it("bumps the restore key only when a rollback or its undo moves the files", () => {
    const receipt = { kind: "checkpointRestored", id: "cr-1", checkpointId: "cp-1", undoCheckpointId: "undo-1", restored: 1, deleted: 0, skipped: 0, failed: 0 } satisfies CheckpointRestoredItem;
    const plain = { ...createRunView({ ...META, runId: "run-1" }), status: "completed" as const };
    const rolled = { ...plain, restored: { checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 0 } };
    const undone = { ...plain, restored: { checkpointId: "undo-1", undoCheckpointId: "undo-2", failed: 0 } };

    expect(restoreStateKey([plain])).toBe(restoreStateKey([plain]));
    expect(restoreStateKey([rolled])).not.toBe(restoreStateKey([plain]));
    expect(restoreStateKey([undone])).not.toBe(restoreStateKey([rolled]));
    // 旧会话里 run 级的 restored 已经丢了，只剩时间线上的回执——此时也必须能看出变化。
    const fromItems = { ...plain, items: [receipt] };
    expect(restoreStateKey([fromItems])).not.toBe(restoreStateKey([plain]));
  });

  it("reads the newest rollback receipt off the timeline when the run-level field is gone", () => {
    const receipt = (id: string, undo: string): CheckpointRestoredItem => ({
      kind: "checkpointRestored",
      id,
      checkpointId: "cp-1",
      undoCheckpointId: undo,
      restored: 0,
      deleted: 1,
      skipped: 0,
      failed: 0,
    });
    expect(lastRestoredFromItems([])).toBeNull();
    // 最近一次回滚说了算（与实时路径上「最后一条事件赢」一致）。
    expect(lastRestoredFromItems([receipt("cr-1", "undo-1"), receipt("cr-2", "undo-2")])).toEqual({
      checkpointId: "cp-1",
      undoCheckpointId: "undo-2",
      failed: 0,
    });
  });

  it("rolls a run's per-call file rows up into one card of changes", () => {
    const row = (id: string, checkpointId: string, files: FilesChangedItem["files"]): FilesChangedItem => ({
      kind: "filesChanged",
      id,
      checkpointId,
      files,
      isSummary: false,
    });
    const rows = [
      row("fc-1", "cp-1", [{ path: "a.rs", kind: "created", addedLines: 3, removedLines: 0, previousPath: "" }]),
      row("fc-2", "cp-1", [
        { path: "a.rs", kind: "modified", addedLines: 2, removedLines: 1, previousPath: "" },
        { path: "b.rs", kind: "modified", addedLines: 1, removedLines: 0, previousPath: "" },
      ]),
    ];
    // 同一路径只留一行：种类取首次（本轮新建的文件仍是 created），行数累加成本轮真实 +/−。
    expect(rollupRunChanges(rows)).toEqual({
      checkpointId: "cp-1",
      files: [
        { path: "a.rs", kind: "created", addedLines: 5, removedLines: 1, previousPath: "" },
        { path: "b.rs", kind: "modified", addedLines: 1, removedLines: 0, previousPath: "" },
      ],
    });
  });

  it("rolls up nothing when the run changed no file, and keeps the newest checkpoint", () => {
    expect(rollupRunChanges([])).toBeNull();
    const row = (id: string, checkpointId: string, files: FilesChangedItem["files"]): FilesChangedItem => ({
      kind: "filesChanged",
      id,
      checkpointId,
      files,
      isSummary: false,
    });
    expect(rollupRunChanges([row("fc-1", "cp-1", [])])).toBeNull();
    const file = { path: "a.rs", kind: "modified" as const, addedLines: 1, removedLines: 0, previousPath: "" };
    // 回滚后又写一轮 = 变更对应更新的检查点，后续恢复应以它为目标。
    expect(rollupRunChanges([row("fc-2", "cp-1", [file]), row("fc-3", "cp-2", [file])])?.checkpointId).toBe("cp-2");
  });

  it("stores QueryRefined on the run view and appends a timeline item", () => {
    seq = 0;
    const state = play([
      ev({ kind: "queryRefined", searchQueries: ["login export", "AuthService"], intent: "implement", byModel: true }),
      ev({ kind: "status", status: "executing" }),
    ]);
    const run = state.runs[0]!;
    expect(run.queryRefined).toMatchObject({
      searchQueries: ["login export", "AuthService"],
      intent: "implement",
      byModel: true,
    });
    expect(run.items.some((i) => i.kind === "queryRefined")).toBe(true);
  });

  it("contextBreakdown keeps one timeline row per run — refreshed in place, not appended", () => {
    seq = 0;
    const state = play([
      ev({
        kind: "contextBreakdown",
        requestPressureTokens: 1200,
        staticPrefixTokens: 400,
        dynamicContextTokens: 500,
        historyTokens: 300,
        maxContextTokens: 8000,
        pressureRatio: 0.15,
        estimatedFromProvider: false,
        recentActions: ["read src/main.rs"],
      }),
      ev({ kind: "status", status: "executing" }),
      ev({
        kind: "contextBreakdown",
        requestPressureTokens: 5000,
        staticPrefixTokens: 400,
        dynamicContextTokens: 500,
        historyTokens: 4600,
        maxContextTokens: 8000,
        pressureRatio: 0.62,
        estimatedFromProvider: false,
        recentActions: ["pruned:c1"],
      }),
    ]);
    const run = state.runs[0]!;
    expect(run.contextBreakdown).toMatchObject({
      requestPressureTokens: 5000,
      recentActions: ["pruned:c1"],
    });
    const rows = run.items.filter((i) => i.kind === "contextBreakdown");
    // One row per run: appending would grow the pane's row list with every turn, which measured
    // 2304 rows / 221.6MB on a single on-disk timeline.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestPressureTokens: 5000 });
  });

  it("sums token usage over runs that reported metrics", () => {
    seq = 0;
    let state = play([ev(metrics(100, 20, 1, 10, { costUsdMicros: 1500, cacheReadTokens: 40 })), ev({ kind: "status", status: "completed" })]);
    expect(conversationUsage(state)).toEqual({ inputTokens: 100, outputTokens: 20, runs: 1, costUsdMicros: 1500, cacheReadTokens: 40 });
    state = reduceConversation(state, { type: "runCreated", run: { ...META, runId: "run-2" } });
    expect(conversationUsage(state)).toEqual({ inputTokens: 100, outputTokens: 20, runs: 1, costUsdMicros: 1500, cacheReadTokens: 40 });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-2",
      event: { seq: 1, timestampMs: 0, ...metrics(5, 5, 0, 1) },
    });
    expect(conversationUsage(state)).toEqual({ inputTokens: 105, outputTokens: 25, runs: 2, costUsdMicros: 1500, cacheReadTokens: 40 });
    expect(conversationUsage(EMPTY_CONVERSATION)).toEqual({ inputTokens: 0, outputTokens: 0, runs: 0, costUsdMicros: 0, cacheReadTokens: 0 });
  });

  it("maps the agent-capability events (tags 22–26)", () => {
    const started: RunEventProto = {
      run_id: "r",
      event_seq: "3",
      timestamp_ms: "0",
      payload: "subagent_started",
      subagent_started: { child_run_id: "child-1", task: "find callers", kind: "explore" },
    };
    expect(normalizeRunEvent(started)).toEqual({ seq: 3, timestampMs: 0, kind: "subagentStarted", childRunId: "child-1", task: "find callers", subagentKind: "explore" });
    const finished: RunEventProto = { run_id: "r", event_seq: "4", timestamp_ms: "0", subagent_finished: { child_run_id: "child-1", status: "RUN_STATUS_COMPLETED", summary_len: 120 } };
    expect(normalizeRunEvent(finished)).toMatchObject({ kind: "subagentFinished", childRunId: "child-1", status: "completed", summaryLen: 120 });
    const plan: RunEventProto = { run_id: "r", event_seq: "5", timestamp_ms: "0", plan_proposed: { call_id: "plan", plan_markdown: "## Plan\n1. a", plan_path: ".laji/plans/20260101-plan.plan.md" } };
    expect(normalizeRunEvent(plan)).toMatchObject({ kind: "planProposed", callId: "plan", planMarkdown: "## Plan\n1. a", planPath: ".laji/plans/20260101-plan.plan.md" });
    // 旧 daemon 不回传 plan_path：字段缺省，前端回退到虚拟路径。
    const legacyPlan: RunEventProto = { run_id: "r", event_seq: "5", timestamp_ms: "0", plan_proposed: { call_id: "plan", plan_markdown: "## Plan\n1. a" } };
    expect(normalizeRunEvent(legacyPlan)).toMatchObject({ kind: "planProposed", planPath: undefined });
    const todos: RunEventProto = {
      run_id: "r",
      event_seq: "6",
      timestamp_ms: "0",
      todos_updated: {
        todos: [
          { id: "1", content: "read", status: "TODO_STATUS_COMPLETED" },
          { id: "2", content: "edit", status: 2 },
          { id: "3", content: "test", status: "TODO_STATUS_PENDING" },
        ],
      },
    };
    expect(normalizeRunEvent(todos)).toMatchObject({
      kind: "todosUpdated",
      todos: [
        { id: "1", content: "read", status: "completed" },
        { id: "2", content: "edit", status: "in_progress" },
        { id: "3", content: "test", status: "pending" },
      ],
    });
    const resolved: RunEventProto = { run_id: "r", event_seq: "7", timestamp_ms: "0", plan_resolved: { approved: true, continuation_run_id: "next", edited: true } };
    expect(normalizeRunEvent(resolved)).toMatchObject({ kind: "planResolved", approved: true, continuationRunId: "next", edited: true });
  });

  it("tracks questions cards and resolution", () => {
    seq = 0;
    let state = play([
      ev({
        kind: "questionsProposed",
        callId: "q1",
        prompt: "What should I do?",
        options: [
          { id: "A", label: "Run locally" },
          { id: "B", label: "Deploy" },
        ],
      }),
      ev({ kind: "status", status: "awaiting" }),
    ]);
    let run = state.runs[0]!;
    expect(run.status).toBe("awaiting");
    expect(run.items[0]).toMatchObject({
      kind: "questions",
      callId: "q1",
      decision: "pending",
      options: [{ id: "A", label: "Run locally" }, { id: "B", label: "Deploy" }],
    });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: ev({ kind: "questionsResolved", callId: "q1", skipped: false, answer: "Run locally" }),
    });
    run = state.runs[0]!;
    expect(run.items[0]).toMatchObject({ kind: "questions", decision: "answered", answer: "Run locally" });
  });

  it("appends todoStarted when a todo enters in_progress", () => {
    seq = 0;
    let state = play([
      ev({ kind: "status", status: "executing" }),
      ev({ kind: "todosUpdated", todos: [{ id: "a", content: "edit handler", status: "in_progress" }] }),
    ]);
    expect(state.runs[0]!.items).toEqual([
      expect.objectContaining({ kind: "todoStarted", todoId: "a", content: "edit handler" }),
    ]);
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: ev({
        kind: "todosUpdated",
        todos: [
          { id: "a", content: "edit handler", status: "completed" },
          { id: "b", content: "run tests", status: "in_progress" },
        ],
      }),
    });
    const items = state.runs[0]!.items.filter((i) => i.kind === "todoStarted");
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ todoId: "b", content: "run tests" });
  });

  it("leaves a finished trace for a step that never entered in_progress", () => {
    // 模型跳步（pending → completed）与续跑里出场即完成的步骤：没有 `todoStarted` 行，
    // 时间线上就整段消失，所以补一条 `todoFinished`。重复上报不重复记。
    seq = 0;
    let state = play([
      ev({ kind: "status", status: "executing" }),
      ev({
        kind: "todosUpdated",
        todos: [
          { id: "a", content: "scan disk", status: "completed" },
          { id: "b", content: "collect sizes", status: "in_progress" },
        ],
      }),
    ]);
    expect(state.runs[0]!.items.map((i) => i.kind)).toEqual(["todoFinished", "todoStarted"]);
    expect(state.runs[0]!.items[0]).toMatchObject({
      kind: "todoFinished",
      todoId: "a",
      status: "completed",
      content: "scan disk",
    });

    // 同一步骤再次以 completed 上报：没有新迁移，不重复补行。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: ev({
        kind: "todosUpdated",
        todos: [
          { id: "a", content: "scan disk", status: "completed" },
          { id: "b", content: "collect sizes", status: "completed" },
        ],
      }),
    });
    expect(state.runs[0]!.items.filter((i) => i.kind === "todoFinished")).toHaveLength(1);
  });

  it("tracks sub-agent cards, todo lists and the plan decision", () => {    seq = 0;
    let state = play([
      ev({ kind: "status", status: "executing" }),
      ev({ kind: "todosUpdated", todos: [{ id: "a", content: "read", status: "in_progress" }] }),
      ev({ kind: "toolStarted", callId: "s1", toolName: "builtin:spawn_subagent", argumentsJson: '{"task":"x"}', preview: "", intent: "" }),
      ev({ kind: "subagentStarted", childRunId: "child", task: "x", subagentKind: "explore" }),
      ev({ kind: "subagentFinished", childRunId: "child", status: "completed", summaryLen: 40 }),
      ev({ kind: "toolFinished", callId: "s1", ok: true, output: "found it", outputBytes: 8, durationMs: 5 }),
      ev({ kind: "todosUpdated", todos: [{ id: "a", content: "read", status: "completed" }, { id: "b", content: "write", status: "pending" }] }),
      ev({ kind: "delta", text: "## Plan\n1. edit" }),
      ev({ kind: "planProposed", callId: "plan", planMarkdown: "## Plan\n1. edit" }),
      ev({ kind: "status", status: "awaiting" }),
    ]);
    let run = state.runs[0]!;
    expect(run.todos).toEqual([{ id: "a", content: "read", status: "completed" }, { id: "b", content: "write", status: "pending" }]);
    expect(run.items.map((i) => i.kind)).toEqual(["todoStarted", "tool", "subagent", "assistant", "plan"]);
    expect(run.items[2]).toMatchObject({ kind: "subagent", childRunId: "child", status: "completed", summaryLen: 40 });
    expect(run.items[4]).toMatchObject({ kind: "plan", callId: "plan", decision: "pending", continuationRunId: null });
    expect(run.status).toBe("awaiting");

    // Local decision → executing; PlanResolved names the continuation run.
    state = reduceConversation(state, { type: "planDecided", runId: "run-1", callId: "plan", decision: "edited" });
    run = state.runs[0]!;
    expect(run.items[4]).toMatchObject({ kind: "plan", decision: "edited" });
    expect(run.status).toBe("executing");
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: ev({ kind: "planResolved", approved: true, continuationRunId: "next-run", edited: true }),
    });
    state = reduceConversation(state, { type: "runEvent", runId: "run-1", event: ev({ kind: "status", status: "completed" }) });
    run = state.runs[0]!;
    expect(run.items[4]).toMatchObject({ kind: "plan", decision: "edited", continuationRunId: "next-run" });
    expect(run.status).toBe("completed");

    // Replay path: no local decision; PlanResolved{approved:false} + cancelled marks the plan rejected.
    seq = 0;
    const rejected = play([
      ev({ kind: "planProposed", callId: "plan", planMarkdown: "p" }),
      ev({ kind: "planResolved", approved: false, continuationRunId: "", edited: false }),
      ev({ kind: "status", status: "cancelled" }),
    ]);
    expect(rejected.runs[0]!.items[0]).toMatchObject({ kind: "plan", decision: "rejected", continuationRunId: null });
    expect(rejected.runs[0]!.status).toBe("cancelled");

    // A plan still pending when the run terminates (cancel / timeout) is shown as rejected.
    seq = 0;
    const timedOut = play([ev({ kind: "planProposed", callId: "plan", planMarkdown: "p" }), ev({ kind: "status", status: "cancelled" })]);
    expect(timedOut.runs[0]!.items[0]).toMatchObject({ kind: "plan", decision: "rejected" });
  });

  it("resolves a pending questions card when the run terminates", () => {
    const ask = () =>
      ev({
        kind: "questionsProposed",
        callId: "q1",
        prompt: "which file?",
        options: [{ id: "a", label: "one" }],
      });

    // Cancel / daemon failure: the card can no longer be answered, so it must leave the dock.
    for (const status of ["cancelled", "failed"] as const) {
      seq = 0;
      const state = play([ev({ kind: "status", status: "awaiting" }), ask(), ev({ kind: "status", status })]);
      expect(state.runs[0]!.items[0]).toMatchObject({ kind: "questions", decision: "skipped" });
      expect(pendingQuestions(state)).toEqual([]);
    }

    // Answered runs keep the real answer; only the still-pending card is closed out.
    seq = 0;
    const answered = play([
      ask(),
      ev({ kind: "questionsResolved", callId: "q1", skipped: false, answer: "one" }),
      ev({ kind: "status", status: "completed" }),
    ]);
    expect(answered.runs[0]!.items[0]).toMatchObject({ kind: "questions", decision: "answered", answer: "one" });
  });

  it("keeps multi_select on questions steps", () => {
    seq = 0;
    const state = play([
      ev({
        kind: "questionsProposed",
        callId: "q2",
        prompt: "pick",
        options: [{ id: "a", label: "one" }],
        multiSelect: true,
        steps: [
          {
            prompt: "pick langs",
            options: [
              { id: "a", label: "Rust" },
              { id: "b", label: "TS" },
            ],
            allowCustom: false,
            customOptionId: "other",
            multiSelect: true,
          },
        ],
      }),
    ]);
    const item = state.runs[0]!.items[0];
    expect(item).toMatchObject({ kind: "questions", multiSelect: true });
    expect(item?.kind === "questions" ? item.steps?.[0]?.multiSelect : undefined).toBe(true);
  });

  it("ignores empty todosUpdated while the run is still executing", () => {
    seq = 0;
    const state = play([
      ev({ kind: "status", status: "executing" }),
      ev({
        kind: "todosUpdated",
        todos: [
          { id: "1", content: "read feed", status: "completed" },
          { id: "2", content: "read css", status: "in_progress" },
        ],
      }),
      ev({ kind: "todosUpdated", todos: [] }),
    ]);
    expect(state.runs[0]!.todos).toEqual([
      { id: "1", content: "read feed", status: "completed" },
      { id: "2", content: "read css", status: "in_progress" },
    ]);
  });

  it("appends tool output deltas while a shell tool is running", () => {
    seq = 0;
    const state = play([
      ev({ kind: "toolStarted", callId: "sh1", toolName: "builtin:run_terminal", argumentsJson: '{"command":"echo hi"}', preview: "", intent: "" }),
      ev({ kind: "toolOutputDelta", callId: "sh1", text: "hi\n" }),
      ev({ kind: "toolOutputDelta", callId: "sh1", text: "done\n" }),
      ev({ kind: "toolFinished", callId: "sh1", ok: true, output: "exit_code=0\nhi\ndone\n", outputBytes: 20, durationMs: 12 }),
    ]);
    const tool = state.runs[0]!.items[0];
    expect(tool).toMatchObject({ kind: "tool", callId: "sh1", state: "ok", output: "exit_code=0\nhi\ndone\n" });
  });

  it("ignores events for unknown runs and duplicate runCreated", () => {
    const state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META });
    expect(reduceConversation(state, { type: "runCreated", run: META })).toBe(state);
    expect(reduceConversation(state, { type: "runEvent", runId: "nope", event: { seq: 1, timestampMs: 0, kind: "delta", text: "x" } })).toBe(state);
  });

  it("drops sparse undefined runs before applying events", () => {
    const sparse: ConversationState = { runs: [] };
    sparse.runs[1] = { ...createRunView(META), status: "executing" };
    const cleaned = normalizeConversationState(sparse);
    expect(cleaned.runs).toHaveLength(1);
    const after = reduceConversation(sparse, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 1, timestampMs: 0, kind: "delta", text: "hi" },
    });
    expect(after.runs).toHaveLength(1);
    expect((after.runs[0]!.items[0] as { text: string }).text).toBe("hi");
  });

  it("conversationSameSession links follow-up turns by parent_run_id", () => {
    const first = { ...createRunView({ ...META, runId: "run-1" }), createdAtMs: 1000, replay: false };
    const followUp = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1" }),
      createdAtMs: 2000,
      replay: false,
    };
    expect(conversationSameSession([first], [followUp], "run-1")).toBe(true);
    expect(conversationSameSession([first], [followUp], null)).toBe(true);
    expect(conversationSameSession([followUp], [first], null)).toBe(false);
  });

  it("bootstrapFromUntrustedCache overlays cached items onto skeleton runs", () => {
    const skeleton = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [],
          lastSeq: 0,
        },
      ],
    };
    const cached = {
      runs: [
        {
          ...createRunView(META),
          status: "executing" as const,
          items: [
            { kind: "reasoning" as const, id: "r1", text: "plan", startedAtMs: 0 },
            {
              kind: "tool" as const,
              id: "t1",
              callId: "t1",
              toolName: "builtin:read_file",
              argumentsJson: "{}",
              state: "ok" as const,
              output: "",
              outputBytes: 0,
              durationMs: 1,
              startedAtMs: 1,
            },
          ],
          lastSeq: 5,
        },
      ],
    };
    const boot = bootstrapFromUntrustedCache(skeleton, cached);
    expect(boot.runs[0]!.items).toHaveLength(2);
  });

  it("bootstrapFromUntrustedCache keeps skeleton when cache lastSeq is zero", () => {
    const skeleton = {
      runs: [{ ...createRunView(META), status: "executing" as const, items: [], lastSeq: 0 }],
    };
    const cached = {
      runs: [{ ...createRunView(META), status: "executing" as const, items: [], lastSeq: 0 }],
    };
    const boot = bootstrapFromUntrustedCache(skeleton, cached);
    expect(boot.runs[0]!.items).toHaveLength(0);
  });

  it("bootstrapFromUntrustedCache keeps skeleton changes when the cache row has none", () => {
    const changes = {
      checkpointId: "cp-1",
      files: [{ path: "src/a.ts", kind: "modified" as const, addedLines: 1, removedLines: 2, previousPath: "" }],
    };
    const skeleton = {
      runs: [{ ...createRunView(META), status: "completed" as const, items: [], lastSeq: 0, changes }],
    };
    const cached = {
      runs: [{ ...createRunView(META), status: "completed" as const, items: [], lastSeq: 7, changes: null }],
    };
    const boot = bootstrapFromUntrustedCache(skeleton, cached);
    expect(boot.runs[0]!.changes).toEqual(changes);
  });

  it("bootstrapFromUntrustedCache keeps skeleton restored when the cache row has none", () => {
    // 同上：回滚回执也是终态之后才到的，老的缓存副本里它是 null——不能反过来把 skeleton 的值抹掉，
    // 否则重进会话就会从「已撤销」跳回未撤销。
    const restored = { checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 0 };
    const skeleton = {
      runs: [{ ...createRunView(META), status: "completed" as const, items: [], lastSeq: 0, restored }],
    };
    const cached = {
      runs: [{ ...createRunView(META), status: "completed" as const, items: [], lastSeq: 7, restored: null }],
    };
    expect(bootstrapFromUntrustedCache(skeleton, cached).runs[0]!.restored).toEqual(restored);
  });

  it("parallelMultitaskParentId branches from the live anchor when parentRunId is still null", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "executing" as const, replay: false };
    const parent = parallelMultitaskParentId({ runs: [main] }, null);
    expect(parent).toBe("run-1");
  });

  it("parallelMultitaskParentId reuses the sibling parent for further parallel sends", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "executing" as const, replay: false };
    const branch = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1" }),
      status: "executing" as const,
      replay: false,
    };
    expect(parallelMultitaskParentId({ runs: [main, branch] }, null)).toBe("run-1");
  });

  it("visibleTimelineRuns keeps only the anchor turn inline during parallel multitask", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "executing" as const, replay: false };
    const a = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: false,
    };
    const b = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: false,
    };
    expect(multitaskAnchorRunId({ runs: [main, a, b] })).toBe("run-1");
    expect(visibleTimelineRuns({ runs: [main, a, b] }).map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("hides a queued run that never executed", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "completed" as const, replay: false };
    // 排队挂起后被移除：daemon 落 CANCELLED，但这条 run 从未执行（无任何内容）—— 时间线不留痕。
    const queued = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1", parallel: true }),
      status: "cancelled" as const,
      replay: false,
      items: [],
    };
    expect(visibleTimelineRuns({ runs: [main, queued] }).map((r) => r.runId)).toEqual(["run-1"]);
    // 但自己发出去、跑过才被停掉的轮次必须留痕（它不是排队项）。
    const stopped = {
      ...createRunView({ ...META, runId: "run-3" }),
      status: "cancelled" as const,
      replay: false,
      items: [],
    };
    expect(visibleTimelineRuns({ runs: [main, stopped] }).map((r) => r.runId)).toEqual(["run-1", "run-3"]);
  });

  it("does not treat spawn_subagent siblings as user parallel multitask", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "executing" as const, replay: false };
    const a = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1" }),
      status: "executing" as const,
      replay: false,
    };
    const b = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1" }),
      status: "executing" as const,
      replay: false,
    };
    expect(parallelBranchParentIds([main, a, b]).has("run-1")).toBe(false);
    expect(parallelBranchRuns({ runs: [main, a, b] })).toEqual([]);
    expect(visibleTimelineRuns({ runs: [main, a, b] }).map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("keeps flagged parallel branches off the main timeline after one of them finishes", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "completed" as const, replay: false };
    const a = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1", parallel: true }),
      status: "completed" as const,
      replay: false,
    };
    const b = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: false,
    };
    // Only one branch is still live, so the concurrency heuristic alone would
    // drop the anchor and pop both branches back inline.
    expect(parallelBranchParentIds([main, a, b]).has("run-1")).toBe(true);
    expect(visibleTimelineRuns({ runs: [main, a, b] }).map((r) => r.runId)).toEqual(["run-1"]);

    const allDone = { ...b, status: "completed" as const };
    // Batch finished: every turn returns to the main session timeline.
    expect(visibleTimelineRuns({ runs: [main, a, allDone] }).map((r) => r.runId)).toEqual(["run-1", "run-2", "run-3"]);
    expect(parallelBranchRuns({ runs: [main, a, allDone] }).map((r) => r.runId)).toEqual([]);
  });

  it("does not hide parallel branches when the anchor turn is missing from the snapshot", () => {
    const a = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: false,
    };
    const b = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: false,
    };
    expect(parallelBranchParentIds([a, b]).has("run-1")).toBe(false);
    expect(visibleTimelineRuns({ runs: [a, b] }).map((r) => r.runId)).toEqual(["run-2", "run-3"]);
  });

  it("keeps replay-marked parallel branches grouped while the batch is still live", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "completed" as const, replay: false };
    const a = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1", parallel: true }),
      status: "completed" as const,
      replay: true,
    };
    const b = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1", parallel: true }),
      status: "executing" as const,
      replay: true,
    };
    expect(parallelBranchParentIds([main, a, b]).has("run-1")).toBe(true);
    expect(visibleTimelineRuns({ runs: [main, a, b] }).map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("visibleTimelineRuns hides child run while spawn tool is still running (mirror race)", () => {
    const parent = {
      ...createRunView({ ...META, runId: "parent" }),
      status: "executing" as const,
      items: [
        {
          kind: "tool" as const,
          id: "spawn-1",
          callId: "spawn-1",
          toolName: "builtin:async_subagent",
          argumentsJson: '{"kind":"explore","task":"search contacts"}',
          output: "",
          state: "running" as const,
          startedAtMs: 1000,
          outputBytes: 0,
          durationMs: 0,
          summary: "",
        },
      ],
    };
    const child = {
      ...createRunView({
        ...META,
        runId: "child-1",
        parentRunId: "parent",
        prompt: "search contacts in dev-platform-examples",
      }),
      status: "executing" as const,
    };
    expect(isDelegatedSubagentChildRun(child, [parent, child])).toBe(true);
    expect(visibleTimelineRuns({ runs: [parent, child] }).map((r) => r.runId)).toEqual(["parent"]);
  });

  it("visibleTimelineRuns hides delegated sub-agent child runs (modal-only)", () => {
    const parent = {
      ...createRunView({ ...META, runId: "parent" }),
      status: "executing" as const,
      items: [
        {
          kind: "subagent" as const,
          id: "sub-child-1",
          childRunId: "child-1",
          task: "long task prompt that must not appear as its own timeline turn",
          subagentKind: "explore",
          summaryLen: 0,
          status: "executing" as const,
        },
      ],
    };
    const child = {
      ...createRunView({
        ...META,
        runId: "child-1",
        parentRunId: "parent",
        prompt: "long task prompt that must not appear as its own timeline turn",
      }),
      status: "executing" as const,
    };
    expect(isDelegatedSubagentChildRun(child, [parent, child])).toBe(true);
    expect(visibleTimelineRuns({ runs: [parent, child] }).map((r) => r.runId)).toEqual(["parent"]);
  });

  it("visibleTimelineRuns hides a nested delegated sub-agent run while the parent's binding has not landed", () => {
    const root = {
      ...createRunView({ ...META, runId: "root" }),
      status: "executing" as const,
      items: [
        {
          kind: "subagent" as const,
          id: "sub-child-1",
          childRunId: "child-1",
          task: "delegate",
          subagentKind: "explore",
          status: "executing" as const,
        },
      ],
    } as RunView;
    const child = {
      ...createRunView({ ...META, runId: "child-1", parentRunId: "root", prompt: "delegate" }),
      status: "executing" as const,
      // 孙 run 的绑定行还没落到 items：子 run 行在，孙 run 也不得成为主时间线的一轮。
      items: [],
    } as RunView;
    const grandchild = {
      ...createRunView({ ...META, runId: "grand-1", parentRunId: "child-1", prompt: "nested delegate" }),
      status: "executing" as const,
    } as RunView;
    expect(isDelegatedSubagentChildRun(grandchild, [root, child, grandchild])).toBe(true);
    expect(visibleTimelineRuns({ runs: [root, child, grandchild] }).map((r) => r.runId)).toEqual(["root"]);
  });

  it("visibleTimelineRuns folds a flagged child but keeps the sub-agent modal's own row", () => {
    const parent = {
      ...createRunView({ ...META, runId: "parent" }),
      status: "executing" as const,
    };
    const child = {
      ...createRunView({
        ...META,
        runId: "child-1",
        parentRunId: "parent",
        subagent: true,
        prompt: "对仓库当前工作树做一次独立复验。",
      }),
      status: "executing" as const,
    };
    expect(visibleTimelineRuns({ runs: [parent, child] }).map((r) => r.runId)).toEqual(["parent"]);
    // 弹层是单行会话：父行不在 runs 里，子 run 自己那一行必须照样渲染。
    expect(visibleTimelineRuns({ runs: [child] }).map((r) => r.runId)).toEqual(["child-1"]);
  });

  it("visibleTimelineRuns keeps sequential follow-ups visible after an earlier sibling finished", () => {
    const main = { ...createRunView({ ...META, runId: "run-1" }), status: "completed" as const, replay: false };
    const firstFollowUp = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1" }),
      status: "completed" as const,
      replay: false,
    };
    const secondFollowUp = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1" }),
      status: "executing" as const,
      replay: false,
    };
    expect(visibleTimelineRuns({ runs: [main, firstFollowUp, secondFollowUp] }).map((r) => r.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
    ]);
  });

  it("parallelBatchStillLive is true while a sibling branch is still running", () => {
    const done = {
      ...createRunView({ ...META, runId: "run-2", parentRunId: "run-1" }),
      status: "completed" as const,
      replay: false,
    };
    const live = {
      ...createRunView({ ...META, runId: "run-3", parentRunId: "run-1" }),
      status: "executing" as const,
      replay: false,
    };
    expect(parallelBatchStillLive({ runs: [done, live] }, "run-2")).toBe(true);
  });

  it("appends budgetLimit item when tool finishes with budget message", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, {
      kind: "toolStarted",
      seq: 1,
      timestampMs: 1,
      callId: "c1",
      toolName: "builtin:grep",
      argumentsJson: "{}",
      preview: "",
      intent: "",
    });
    run = applyRunEvent(run, {
      kind: "toolFinished",
      seq: 2,
      timestampMs: 2,
      callId: "c1",
      ok: false,
      output: "not executed: tool call budget of 40 reached",
      outputBytes: 40,
      durationMs: 0,
    });
    const item = run.items.find((i) => i.kind === "budgetLimit");
    expect(item).toMatchObject({ kind: "budgetLimit", max: 40, limitKind: "tool" });
  });

  it("collectSubagentWatchHints merges subagent rows and async spawn output", () => {
    const run = createRunView(META);
    run.items = bindSubagentsToSpawnTools([
      {
        kind: "tool",
        id: "t-async",
        callId: "c-async",
        toolName: "builtin:async_subagent",
        argumentsJson: "{}",
        state: "ok",
        output: "[sub-agent child-async (general) Running]\nstarted",
        outputBytes: 8,
        durationMs: 1,
        startedAtMs: 1,
      },
      {
        kind: "subagent",
        id: "sub-sync",
        childRunId: "child-sync",
        task: "sync task",
        subagentKind: "explore",
        status: "executing",
        summaryLen: 0,
      },
    ]);
    expect(collectSubagentWatchHints(run).map((h) => h.childRunId).sort()).toEqual(["child-async", "child-sync"]);
  });

  it("bindSubagentsToSpawnTools restores childRunId from spawn output", () => {
    const items = bindSubagentsToSpawnTools([
      {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "builtin:spawn_subagent",
        argumentsJson: "{}",
        state: "ok",
        output: "[sub-agent child-9 (explore) Completed]\nok",
        outputBytes: 4,
        durationMs: 1,
        startedAtMs: 1,
      },
      {
        kind: "subagent",
        id: "sub-seq-1",
        childRunId: "",
        task: "find callers",
        subagentKind: "explore",
        status: "completed",
        summaryLen: 2,
      },
    ]);
    expect(items[1]?.kind).toBe("subagent");
    if (items[1]?.kind !== "subagent") throw new Error("expected subagent");
    expect(items[1].childRunId).toBe("child-9");
    expect(resolveSubagentChildRunId({ runs: [{ ...createRunView(META), items }] }, "child-9")).toBe("child-9");
    expect(seedSubagentOverlayConversation({ runs: [{ ...createRunView(META), items }] }, "child-9")).not.toBeNull();
  });

  it("seedSubagentOverlayConversation prefers mirrored child run items on the parent session", () => {
    const childMeta: RunMeta = {
      ...META,
      runId: "child-9",
      prompt: "explore handlers",
      parentRunId: "run-1",
      replay: false,
    };
    const parent: ConversationState = {
      runs: [
        {
          ...createRunView(META),
          items: [],
        },
        {
          ...createRunView(childMeta),
          status: "executing",
          items: [
            { kind: "reasoning", id: "r1", text: "reading files", startedAtMs: 0 },
            {
              kind: "tool",
              id: "t1",
              callId: "c1",
              toolName: "builtin:read_file",
              argumentsJson: "{}",
              state: "ok",
              output: "ok",
              outputBytes: 2,
              durationMs: 1,
              startedAtMs: 1,
            },
          ],
          lastSeq: 2,
        },
      ],
    };
    const seeded = seedSubagentOverlayConversation(parent, "child-9");
    expect(seeded?.runs[0]?.items).toHaveLength(2);
  });

  it("prepareSubagentOverlayAfterSummary keeps mirrored timeline when daemon shell arrives empty", () => {
    const childMeta: RunMeta = {
      ...META,
      runId: "child-9",
      prompt: "explore handlers",
      parentRunId: "run-1",
      replay: true,
    };
    const parent: ConversationState = {
      runs: [
        createRunView(META),
        {
          ...createRunView(childMeta),
          status: "completed",
          endedAtMs: 2000,
          items: [{ kind: "assistant", id: "a1", text: "done" }],
          lastSeq: 1,
        },
      ],
    };
    const overlay = prepareSubagentOverlayAfterSummary(parent, null, childMeta, "completed", "child-9");
    expect(overlay.runs[0]?.items).toHaveLength(1);
    expect(overlay.runs[0]?.status).toBe("completed");
  });
});

describe("user attachments survive a session reload", () => {
  it("restores `explicitPaths` from replayed mediaAttached events", () => {
    const state = play([
      ev({ kind: "mediaAttached", path: ".laji/paste/image-3.png", mimeType: "image/png", source: "user", bytes: 12 }),
      ev({ kind: "mediaAttached", path: ".laji/paste/image-4.png", mimeType: "image/png", source: "user", bytes: 34 }),
    ]);
    expect(state.runs[0]!.explicitPaths).toEqual([".laji/paste/image-3.png", ".laji/paste/image-4.png"]);
  });

  it("dedupes the live merge (path already on RunMeta) and normalizes separators", () => {
    const live = { ...META, explicitPaths: [".laji/paste/image-3.png"] };
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: live });
    for (const path of [".laji\\paste\\image-3.png", "./.laji/paste/image-3.png"]) {
      state = reduceConversation(state, {
        type: "runEvent",
        runId: "run-1",
        event: ev({ kind: "mediaAttached", path, mimeType: "image/png", source: "user", bytes: 12 }),
      });
    }
    expect(state.runs[0]!.explicitPaths).toEqual([".laji/paste/image-3.png"]);
  });

  it("ignores tool-sourced media (read_file / browser / generate_image)", () => {
    const state = play([
      ev({ kind: "mediaAttached", path: ".laji/paste/shot.png", mimeType: "image/png", source: "read_file", bytes: 12 }),
      ev({ kind: "mediaAttached", path: ".laji/paste/shot2.png", mimeType: "image/png", source: "browser", bytes: 12 }),
    ]);
    expect(state.runs[0]!.explicitPaths).toEqual([]);
  });
});

const APPROVAL_EVENT: RunEventBody = {
  kind: "approval",
  callId: "call-1",
  toolName: "builtin:write_file",
  argumentsJson: "{}",
  reason: "write",
  preview: "",
};

/**
 * 2026-10-08：打开一个 `finished=5 live=0` 的历史会话，126 ms 后胶囊数出两轮「运行中」——重放
 * 会把早已了结的审批重新投递，而这些转瞬即灭的瞬时态被当成事实。
 */
describe("a finished turn never reads as live again", () => {
  it("keeps a replayed approval_requested from pulling the turn back to awaiting", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META, status: "completed" });
    state = reduceConversation(state, { type: "runEvent", runId: "run-1", event: ev(APPROVAL_EVENT) });

    expect(state.runs[0]!.status).toBe("completed");
    // 重放窗口里那条 pending 审批不得进「待审批」计数。
    expect(pendingApprovals(state)).toHaveLength(0);
  });

  it("still surfaces an approval on a turn that is genuinely running", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META, status: "executing" });
    state = reduceConversation(state, { type: "runEvent", runId: "run-1", event: ev(APPROVAL_EVENT) });

    expect(state.runs[0]!.status).toBe("awaiting");
    expect(pendingApprovals(state)).toHaveLength(1);
  });
});

describe("composer「N 个运行中」口径", () => {
  it("counts executing / awaiting only, never placeholders", () => {
    const conversation: ConversationState = {
      runs: [
        { ...createRunView(META, "created"), runId: "queued" },
        { ...createRunView(META, "unknown"), runId: "unknown" },
        { ...createRunView(META, "executing"), runId: "executing" },
        { ...createRunView(META, "awaiting"), runId: "awaiting" },
        { ...createRunView(META, "completed"), runId: "finished" },
        { ...createRunView(META, "executing"), runId: "replayed", replay: true },
      ],
    };

    expect(workingComposerRuns(conversation).map((r) => r.runId)).toEqual(["executing", "awaiting"]);
  });
});

describe("mirrored child seeding", () => {
  it("keeps a card's terminal status and otherwise stays a placeholder", () => {
    expect(mirroredChildSeedStatus("completed")).toBe("completed");
    expect(mirroredChildSeedStatus("failed")).toBe("failed");
    expect(mirroredChildSeedStatus("executing")).toBe("created");
    expect(mirroredChildSeedStatus("unknown")).toBe("created");
    expect(mirroredChildSeedStatus(null)).toBe("created");
  });

  it("carries the card status into the mirror hints", () => {
    const run = createRunView(META);
    run.items = [
      {
        kind: "subagent",
        id: "sub-child-a",
        childRunId: "child-a",
        task: "verify the fix",
        subagentKind: "explore",
        status: "completed",
        summaryLen: 0,
      },
      {
        kind: "tool",
        id: "tool-async",
        callId: "call-async",
        toolName: "builtin:async_subagent",
        argumentsJson: "{}",
        state: "ok",
        output: "[sub-agent child-b (general) Running]\nstarted",
        outputBytes: 8,
        durationMs: 1,
        startedAtMs: 1,
      },
    ];

    const hints = collectSubagentWatchHints(run).sort((a, b) => a.childRunId.localeCompare(b.childRunId));
    expect(hints.map((h) => [h.childRunId, h.status])).toEqual([
      ["child-a", "completed"],
      ["child-b", null],
    ]);
  });

  it("keeps a freshly seeded mirror row out of「运行中」and settles it from a seq-0 terminal", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, {
      type: "runCreated",
      run: META,
      status: mirroredChildSeedStatus("executing"),
    });
    // 播种 `executing`（宿主此前的写法）会直接点亮胶囊，`created` 占位不会。
    expect(workingComposerRuns(state)).toHaveLength(0);

    // 宿主拿 daemon 的终态收口镜像子 run 时发的是 `seq: 0`（没有活跃流，水位不能动）。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { kind: "status", status: "completed", seq: 0, timestampMs: 2000 },
    });
    expect(state.runs[0]!.status).toBe("completed");

    // 随后重放里那条 `executing` 不得把已经收口的行拉回「在跑」。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: ev({ kind: "status", status: "executing" }),
    });
    expect(state.runs[0]!.status).toBe("completed");
  });

  it("seeds a finished child as finished, and the old guess lights the pill up", () => {
    const settled = reduceConversation(EMPTY_CONVERSATION, {
      type: "runCreated",
      run: META,
      status: mirroredChildSeedStatus("completed"),
    });
    expect(settled.runs[0]!.status).toBe("completed");
    expect(workingComposerRuns(settled)).toHaveLength(0);

    // 对照：修复前宿主猜的 `executing` —— 同一行就被算成「在跑」。
    const guessing = reduceConversation(EMPTY_CONVERSATION, {
      type: "runCreated",
      run: META,
      status: "executing",
    });
    expect(workingComposerRuns(guessing).map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("carries mirror-stream health into the projection and back", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META, status: "created" });
    state = reduceConversation(state, { type: "subagentMirrorHealth", runId: "run-1", desynced: true });
    expect(state.runs[0]!.mirrorDesynced).toBe(true);

    state = reduceConversation(state, { type: "subagentMirrorHealth", runId: "run-1", desynced: false });
    expect(state.runs[0]!.mirrorDesynced).toBe(false);
  });
});
