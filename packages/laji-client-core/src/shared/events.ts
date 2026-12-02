// Normalised run events shared by the extension host and the webview.
//
// The host converts raw gRPC `RunEvent` objects (see `protocol.ts`) into this
// discriminated union before posting them to the webview, so the webview never
// depends on proto-loader field naming or 64-bit string encoding.

import type { SideEvidenceMeta } from "./model";
import type {
  DeltaKindProto,
  FileChangeKindProto,
  RunEventProto,
  RunStatusProto,
  SideEvidenceMetaProto,
  TodoStatusProto,
} from "./protocol";

export type RunStatus = "created" | "executing" | "awaiting" | "completed" | "failed" | "cancelled" | "unknown";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoEntry {
  id: string;
  content: string;
  status: TodoStatus;
}

export function todoStatusFromProto(s: TodoStatusProto | number | undefined): TodoStatus {
  switch (s) {
    case "TODO_STATUS_IN_PROGRESS":
    case 2:
      return "in_progress";
    case "TODO_STATUS_COMPLETED":
    case 3:
      return "completed";
    case "TODO_STATUS_CANCELLED":
    case 4:
      return "cancelled";
    default:
      return "pending";
  }
}

export type FileChangeKind = "created" | "modified" | "deleted" | "renamed" | "unknown";

export interface FileChange {
  path: string;
  kind: FileChangeKind;
  addedLines: number;
  removedLines: number;
  /** Set for renames only. */
  previousPath: string;
}

export function fileChangeKindFromProto(k: FileChangeKindProto | number | undefined): FileChangeKind {
  switch (k) {
    case "FILE_CHANGE_KIND_CREATED":
    case 1:
      return "created";
    case "FILE_CHANGE_KIND_MODIFIED":
    case 2:
      return "modified";
    case "FILE_CHANGE_KIND_DELETED":
    case 3:
      return "deleted";
    case "FILE_CHANGE_KIND_RENAMED":
    case 4:
      return "renamed";
    default:
      return "unknown";
  }
}

export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

export function isTerminalStatus(s: RunStatus): boolean {
  return TERMINAL_STATUSES.has(s);
}

export function runStatusFromProto(s: RunStatusProto | number | undefined): RunStatus {
  switch (s) {
    case "RUN_STATUS_CREATED":
    case 1:
      return "created";
    case "RUN_STATUS_EXECUTING":
    case 2:
      return "executing";
    case "RUN_STATUS_AWAITING_APPROVAL":
    case 3:
      return "awaiting";
    case "RUN_STATUS_COMPLETED":
    case 4:
      return "completed";
    case "RUN_STATUS_FAILED":
    case 5:
      return "failed";
    case "RUN_STATUS_CANCELLED":
    case 6:
      return "cancelled";
    default:
      return "unknown";
  }
}

interface EventBase {
  seq: number;
  timestampMs: number;
}

/** `DeltaKind` → boolean; anything unknown is treated as answer text so nothing is hidden. */
export function isReasoningDelta(k: DeltaKindProto | number | undefined): boolean {
  return k === "DELTA_KIND_REASONING" || k === 1;
}

export type RunEvent = EventBase &
  (
    | { kind: "status"; status: RunStatus }
    | { kind: "delta"; text: string }
    /** `AssistantDelta` with `kind = REASONING`: the model's thinking, shown folded and never part of the answer. */
    | { kind: "reasoning"; text: string }
    /**
     * `ReasoningFinished`: this turn's reasoning segment is closed — no further `reasoning`
     * deltas will follow. Renders **no row**: it exists so the timeline tail stops being the
     * Think row, which lets the live tail fall through to 「规划下一步」 while the model is
     * still composing tool-call arguments (a gap that can last seconds and previously left the
     * stream stuck on 「Think · 思考中」).
     */
    | { kind: "reasoningFinished"; reason: string; reasoningBytes: number }
    /**
     * `ToolArgsStreaming`: the model has started emitting a tool call's argument JSON
     * (`write_file` streams a whole file body, which can take tens of seconds). Renders a
     * placeholder row so the timeline is not empty until `ToolStarted`. `callId` may be "".
     */
    | { kind: "toolArgsStreaming"; callId: string; toolName: string }
    | {
        kind: "toolStarted";
        callId: string;
        toolName: string;
        argumentsJson: string;
        preview: string;
        /** 模型给这次调用写的动作短语；空 = 没写或旧 daemon。 */
        intent: string;
      }
    | { kind: "toolOutputDelta"; callId: string; text: string }
    | {
        kind: "toolProgress";
        callId: string;
        phase: string;
        detail: string;
        done: number;
        total: number;
      }
    | {
        kind: "toolFinished";
        callId: string;
        ok: boolean;
        output: string;
        outputBytes: number;
        durationMs: number;
        sideEvidence?: SideEvidenceMeta;
      }
    /**
     * `RunMetrics`. `costUsdMicros` / `cacheReadTokens` / `cached` / `profile` / `modelCalls`
     * are 0 / false / "" when the daemon predates them (proto3 defaults), so the UI hides them then.
     */
    | {
        kind: "metrics";
        inputTokens: number;
        outputTokens: number;
        toolCalls: number;
        wallMs: number;
        /** Micro-USD; 0 = unknown price or older daemon. */
        costUsdMicros: number;
        cacheReadTokens: number;
        cached: boolean;
        profile: string;
        modelCalls: number;
      }
    | { kind: "error"; code: string; message: string }
    | {
        kind: "approval";
        callId: string;
        toolName: string;
        argumentsJson: string;
        reason: string;
        preview: string;
        /** `security:{gate}` / `security:mcp_grant` / `policy:approval`；缺省 = 未知（旧 daemon / 测试夹）。 */
        source?: string;
        /** `low` / `medium` / `high` / `critical`；缺省 = 未上送。 */
        risk?: string;
        /** 剩余审批秒数；缺省 / 0 = 未知。 */
        timeoutSecs?: number;
      }
    /** Write tool landed on disk (per call), or the end-of-run summary (`isSummary`). */
    | { kind: "filesChanged"; checkpointId: string; files: FileChange[]; isSummary: boolean }
    | {
        kind: "contextCompacted";
        beforeTokens: number;
        afterTokens: number;
        messagesBefore: number;
        messagesAfter: number;
        summarizedByModel: boolean;
        /** Chars dropped by head/tail pruning of oversized tool results before summarising. */
        prunedChars: number;
        /** File reads collapsed into their latest version. */
        collapsedReads: number;
        /** Summary was built to keep the prompt prefix cacheable. */
        cacheAwareSummary: boolean;
        /** Empty on a daemon that predates the field (proto3 default). */
        compactionId: string;
        /** Images degraded to a `[image omitted …]` placeholder this round. */
        strippedImages: number;
        /** Oversized images replaced by a smaller copy instead of being dropped. */
        downsampledImages: number;
        /** Workspace-relative paths that can still be opened / re-attached. */
        omittedImagePaths: string[];
      }
    /** Tag 43: memory write (remember / forget / correct / digest / extract). */
    | {
        kind: "memoryWritten";
        action: string;
        outcome: string;
        note: string;
        entryId: string;
        reason: string;
      }
    /** Tag 29: token breakdown for the Context panel (pressure ratio + layer split). */
    | {
        kind: "contextBreakdown";
        requestPressureTokens: number;
        staticPrefixTokens: number;
        dynamicContextTokens: number;
        historyTokens: number;
        maxContextTokens: number;
        pressureRatio: number;
        estimatedFromProvider: boolean;
        recentActions: string[];
      }
    /** `RestoreCheckpoint` ran for this run (arrives after the terminal status, on replay or synthesised locally). */
    | {
        kind: "checkpointRestored";
        checkpointId: string;
        undoCheckpointId: string;
        restored: number;
        deleted: number;
        skipped: number;
        failed: number;
      }
    /** Tag 22: a sub-agent run was created; its events live under `childRunId`. */
    | { kind: "subagentStarted"; childRunId: string; task: string; subagentKind: string }
    /** Tag 23: the sub-agent run ended and its summary was fed back to the parent. */
    | { kind: "subagentFinished"; childRunId: string; status: RunStatus; summaryLen: number }
    /** Tag 24: Plan mode proposal; the run sits in AWAITING_APPROVAL until `approvePlan`. */
    | { kind: "planProposed"; callId: string; planMarkdown: string; planPath?: string }
    /** Tag 25: full replacement of the run's todo list. */
    | { kind: "todosUpdated"; todos: TodoEntry[] }
    /** Tag 26: the plan decision was processed; `continuationRunId` executes the plan when approved. */
    | { kind: "planResolved"; approved: boolean; continuationRunId: string; edited: boolean }
    /** Tag 27: the gateway switched the run to a fallback profile (sticky for the rest of the run). */
    | { kind: "modelFallback"; fromProfile: string; toProfile: string; reason: string; fromModel: string; toModel: string }
    /** Tag 28: a single tool was excluded for this run after invalid schema. */
    | { kind: "mcpConnectorExcluded"; server: string; toolName: string; reason: string; toolsRemoved: number }
    /** Tag 41: Media Plane accepted an image for Vision (bookkeeping; no card). */
    | { kind: "mediaAttached"; path: string; mimeType: string; source: string; bytes: number }
    /** Tag 42: Media Plane rejected an attachment (budget / format / vision unsupported). */
    | { kind: "mediaRejected"; path: string; reason: string }
    /** Tag 30: a tool result was trimmed to fit the context budget. Bookkeeping; no card. */
    | { kind: "toolResultPruned"; callId: string; charsBefore: number; charsAfter: number; originalHash: string }
    /** Tag 32: user question refined for index pre-retrieval (search queries + intent). */
    | { kind: "queryRefined"; searchQueries: string[]; intent: string; byModel: boolean }
    /** Tag 39: intent routing — requested vs effective tool surface. */
    | {
        kind: "intentRouted";
        requestedSurface: string;
        effectiveSurface: string;
        intent: string;
        tier: number;
        reasons: string[];
        suppressRepoTools: boolean;
      }
    /** Tag 33: severe ambiguity — run ends with a clarifying question (no tool loop). */
    | { kind: "queryClarification"; question: string }
    /** Tag 36: multi-choice clarification (`builtin:ask_questions`). */
    | {
        kind: "questionsProposed";
        callId: string;
        prompt: string;
        options: Array<{ id: string; label: string }>;
        allowCustom?: boolean;
        customOptionId?: string;
        multiSelect?: boolean;
        steps?: Array<{
          prompt: string;
          options: Array<{ id: string; label: string }>;
          allowCustom?: boolean;
          customOptionId?: string;
          multiSelect?: boolean;
        }>;
      }
    /** Tag 37: user answered or skipped the questions card. */
    | { kind: "questionsResolved"; callId: string; skipped: boolean; answer: string }
    /** Tag 34: agent proposed switching Composer mode (`builtin:switch_mode`). */
    | { kind: "modeSwitchRequested"; callId: string; targetMode: string; reason: string }
    /** Tag 35: mode switch decision; `continuationRunId` set when switching to plan. */
    | {
        kind: "modeSwitchResolved";
        approved: boolean;
        targetMode: string;
        continuationRunId: string;
      }
    /** Tag 38: tool/turn budget exhausted; client shows Resume (Cursor-style). */
    | { kind: "budgetLimit"; used: number; max: number; limitKind: "tool" | "turn" }
    /**
     * Payload member this build does not know (a newer daemon appended to the
     * `oneof`). Kept so the UI can show a generic card instead of dropping data.
     */
    | { kind: "unknown"; payloadName: string; detailJson: string }
  );

/** Upper bound for the JSON rendered in a generic event card; the daemon caps outputs at a few KiB anyway. */
const UNKNOWN_DETAIL_MAX_CHARS = 4_000;

function toNumber(v: string | number | undefined): number {
  if (typeof v === "number") {
    return v;
  }
  if (typeof v === "string" && v !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * Convert a raw gRPC event into the UI union.
 *
 * - Known `oneof` members map to their typed variant.
 * - A populated member this build does not recognise becomes `kind: "unknown"`
 *   carrying the member name and its JSON, so newer daemon events (e.g. the
 *   FilesChanged / checkpoint / context_compacted family) render as a generic
 *   card instead of being dropped.
 * - Returns `null` only when no payload member is present at all (protobuf
 *   decoders drop fields absent from the loaded .proto, leaving nothing to show).
 */
export function normalizeRunEvent(raw: RunEventProto): RunEvent | null {
  const base: EventBase = { seq: toNumber(raw.event_seq), timestampMs: toNumber(raw.timestamp_ms) };
  // proto-loader sets `payload` to the populated member name when `oneofs: true`;
  // fall back to probing members so hand-built fixtures in tests also work.
  const which = raw.payload ?? detectPayload(raw);
  switch (which) {
    case "status_changed":
      return { ...base, kind: "status", status: runStatusFromProto(raw.status_changed?.status) };
    case "assistant_delta": {
      const text = raw.assistant_delta?.text_delta ?? "";
      return isReasoningDelta(raw.assistant_delta?.kind) ? { ...base, kind: "reasoning", text } : { ...base, kind: "delta", text };
    }
    case "reasoning_finished":
      return {
        ...base,
        kind: "reasoningFinished",
        reason: raw.reasoning_finished?.reason ?? "",
        reasoningBytes: toNumber(raw.reasoning_finished?.reasoning_bytes),
      };
    case "tool_args_streaming": {
      const a = raw.tool_args_streaming;
      if (!a || !a.tool_name) return null;
      return { ...base, kind: "toolArgsStreaming", callId: a.call_id ?? "", toolName: a.tool_name };
    }
    case "tool_started": {
      const t = raw.tool_started;
      if (!t) return null;
      return {
        ...base,
        kind: "toolStarted",
        callId: t.call_id,
        toolName: t.tool_name,
        argumentsJson: t.arguments_json ?? "",
        preview: t.preview ?? "",
        intent: t.intent ?? "",
      };
    }
    case "tool_output_delta": {
      const d = raw.tool_output_delta;
      if (!d) return null;
      return { ...base, kind: "toolOutputDelta", callId: d.call_id, text: d.text_delta ?? "" };
    }
    case "tool_progress": {
      const p = raw.tool_progress as
        | { call_id?: string; phase?: string; detail?: string; done?: number; total?: number }
        | undefined;
      if (!p?.call_id) return null;
      return {
        ...base,
        kind: "toolProgress",
        callId: p.call_id,
        phase: p.phase ?? "",
        detail: p.detail ?? "",
        done: toNumber(p.done),
        total: toNumber(p.total),
      };
    }
    case "tool_finished": {
      const t = raw.tool_finished;
      if (!t) return null;
      const sideEvidence = sideEvidenceFromProto(t.side_evidence);
      return {
        ...base,
        kind: "toolFinished",
        callId: t.call_id,
        ok: Boolean(t.ok),
        output: t.output ?? "",
        outputBytes: toNumber(t.output_bytes),
        durationMs: toNumber(t.duration_ms),
        ...(sideEvidence ? { sideEvidence } : {}),
      };
    }
    case "metrics": {
      const m = raw.metrics;
      if (!m) return null;
      return {
        ...base,
        kind: "metrics",
        inputTokens: toNumber(m.input_tokens),
        outputTokens: toNumber(m.output_tokens),
        toolCalls: toNumber(m.tool_calls),
        wallMs: toNumber(m.wall_ms),
        costUsdMicros: toNumber(m.cost_usd_micros),
        cacheReadTokens: toNumber(m.cache_read_tokens),
        cached: Boolean(m.cached),
        profile: m.profile ?? "",
        modelCalls: toNumber(m.model_calls),
      };
    }
    case "error":
      return { ...base, kind: "error", code: raw.error?.code ?? "unknown", message: raw.error?.message ?? "" };
    case "approval_requested": {
      const a = raw.approval_requested;
      if (!a) return null;
      return {
        ...base,
        kind: "approval",
        callId: a.call_id,
        toolName: a.tool_name,
        argumentsJson: a.arguments_json ?? "",
        reason: a.reason ?? "",
        preview: a.preview ?? "",
        source: a.source ?? "",
        risk: a.risk ?? "",
        timeoutSecs: toNumber(a.timeout_secs),
      };
    }
    case "files_changed": {
      const f = raw.files_changed;
      if (!f) return null;
      return {
        ...base,
        kind: "filesChanged",
        checkpointId: f.checkpoint_id ?? "",
        isSummary: Boolean(f.is_summary),
        files: (f.files ?? []).map((c) => ({
          path: c.path ?? "",
          kind: fileChangeKindFromProto(c.kind),
          addedLines: toNumber(c.added_lines),
          removedLines: toNumber(c.removed_lines),
          previousPath: c.previous_path ?? "",
        })),
      };
    }
    case "context_compacted": {
      const c = raw.context_compacted;
      if (!c) return null;
      return {
        ...base,
        kind: "contextCompacted",
        beforeTokens: toNumber(c.before_tokens),
        afterTokens: toNumber(c.after_tokens),
        messagesBefore: toNumber(c.messages_before),
        messagesAfter: toNumber(c.messages_after),
        summarizedByModel: Boolean(c.summarized_by_model),
        prunedChars: toNumber(c.pruned_chars),
        collapsedReads: toNumber(c.collapsed_reads),
        cacheAwareSummary: Boolean(c.cache_aware_summary),
        compactionId: c.compaction_id ?? "",
        strippedImages: toNumber(c.stripped_images),
        downsampledImages: toNumber(c.downsampled_images),
        omittedImagePaths: (c.omitted_image_paths ?? []).filter((p) => typeof p === "string"),
      };
    }
    case "memory_written": {
      const m = raw.memory_written;
      if (!m) return null;
      return {
        ...base,
        kind: "memoryWritten",
        action: m.action ?? "",
        outcome: m.outcome ?? "",
        note: m.note ?? "",
        entryId: m.entry_id ?? "",
        reason: m.reason ?? "",
      };
    }
    case "context_breakdown": {
      const b = raw.context_breakdown;
      if (!b) return null;
      return {
        ...base,
        kind: "contextBreakdown",
        requestPressureTokens: toNumber(b.request_pressure_tokens),
        staticPrefixTokens: toNumber(b.static_prefix_tokens),
        dynamicContextTokens: toNumber(b.dynamic_context_tokens),
        historyTokens: toNumber(b.history_tokens),
        maxContextTokens: toNumber(b.max_context_tokens),
        pressureRatio: Number(b.pressure_ratio ?? 0),
        estimatedFromProvider: Boolean(b.estimated_from_provider),
        recentActions: b.recent_actions ?? [],
      };
    }
    case "tool_result_pruned": {
      const p = raw.tool_result_pruned;
      if (!p) return null;
      return {
        ...base,
        kind: "toolResultPruned",
        callId: p.call_id ?? "",
        charsBefore: toNumber(p.chars_before),
        charsAfter: toNumber(p.chars_after),
        originalHash: p.original_hash ?? "",
      };
    }
    case "checkpoint_restored": {
      const r = raw.checkpoint_restored;
      if (!r) return null;
      return {
        ...base,
        kind: "checkpointRestored",
        checkpointId: r.checkpoint_id ?? "",
        undoCheckpointId: r.undo_checkpoint_id ?? "",
        restored: toNumber(r.restored),
        deleted: toNumber(r.deleted),
        skipped: toNumber(r.skipped),
        failed: toNumber(r.failed),
      };
    }
    case "subagent_started": {
      const s = raw.subagent_started;
      if (!s) return null;
      return { ...base, kind: "subagentStarted", childRunId: s.child_run_id ?? "", task: s.task ?? "", subagentKind: s.kind ?? "" };
    }
    case "subagent_finished": {
      const s = raw.subagent_finished;
      if (!s) return null;
      return { ...base, kind: "subagentFinished", childRunId: s.child_run_id ?? "", status: runStatusFromProto(s.status), summaryLen: toNumber(s.summary_len) };
    }
    case "plan_proposed": {
      const p = raw.plan_proposed;
      if (!p) return null;
      return {
        ...base,
        kind: "planProposed",
        callId: p.call_id ?? "",
        planMarkdown: p.plan_markdown ?? "",
        planPath: p.plan_path || undefined,
      };
    }
    case "todos_updated": {
      const t = raw.todos_updated;
      if (!t) return null;
      return {
        ...base,
        kind: "todosUpdated",
        todos: (t.todos ?? []).map((i) => ({ id: i.id ?? "", content: i.content ?? "", status: todoStatusFromProto(i.status) })),
      };
    }
    case "plan_resolved": {
      const p = raw.plan_resolved;
      if (!p) return null;
      return { ...base, kind: "planResolved", approved: Boolean(p.approved), continuationRunId: p.continuation_run_id ?? "", edited: Boolean(p.edited) };
    }
    case "model_fallback": {
      const f = raw.model_fallback;
      if (!f) return null;
      return {
        ...base,
        kind: "modelFallback",
        fromProfile: f.from_profile ?? "",
        toProfile: f.to_profile ?? "",
        reason: f.reason ?? "",
        fromModel: f.from_model ?? "",
        toModel: f.to_model ?? "",
      };
    }
    case "mcp_connector_excluded": {
      const m = raw.mcp_connector_excluded;
      if (!m) return null;
      return {
        ...base,
        kind: "mcpConnectorExcluded",
        server: m.server ?? "",
        toolName: m.tool_name ?? "",
        reason: m.reason ?? "",
        toolsRemoved: toNumber(m.tools_removed),
      };
    }
    case "media_attached": {
      const m = raw.media_attached;
      if (!m) return null;
      return {
        ...base,
        kind: "mediaAttached",
        path: m.path ?? "",
        mimeType: m.mime_type ?? "",
        source: m.source ?? "",
        bytes: toNumber(m.bytes),
      };
    }
    case "media_rejected": {
      const m = raw.media_rejected;
      if (!m) return null;
      return {
        ...base,
        kind: "mediaRejected",
        path: m.path ?? "",
        reason: m.reason ?? "",
      };
    }
    case "query_refined": {
      const q = raw.query_refined;
      if (!q) return null;
      return {
        ...base,
        kind: "queryRefined",
        searchQueries: q.search_queries ?? [],
        intent: q.intent ?? "",
        byModel: Boolean(q.by_model),
      };
    }
    case "query_clarification_requested": {
      const q = raw.query_clarification_requested;
      if (!q) return null;
      return { ...base, kind: "queryClarification", question: q.question ?? "" };
    }
    case "questions_proposed": {
      const q = raw.questions_proposed as
        | {
            call_id?: string;
            prompt?: string;
            options?: Array<{ id?: string; label?: string }>;
            allow_custom?: boolean;
            custom_option_id?: string;
            multi_select?: boolean;
            steps?: Array<{
              prompt?: string;
              options?: Array<{ id?: string; label?: string }>;
              allow_custom?: boolean;
              custom_option_id?: string;
              multi_select?: boolean;
            }>;
          }
        | undefined;
      if (!q) return null;
      const mapStep = (s: {
        prompt?: string;
        options?: Array<{ id?: string; label?: string }>;
        allow_custom?: boolean;
        custom_option_id?: string;
        multi_select?: boolean;
      }) => ({
        prompt: s.prompt ?? "",
        options: (s.options ?? []).map((o) => ({ id: o.id ?? "", label: o.label ?? "" })),
        allowCustom: s.allow_custom ?? true,
        customOptionId: s.custom_option_id ?? "other",
        multiSelect: s.multi_select ?? false,
      });
      const steps = (q.steps ?? []).map(mapStep);
      return {
        ...base,
        kind: "questionsProposed",
        callId: q.call_id ?? "",
        prompt: q.prompt ?? "",
        options: (q.options ?? []).map((o) => ({ id: o.id ?? "", label: o.label ?? "" })),
        allowCustom: q.allow_custom,
        customOptionId: q.custom_option_id,
        multiSelect: q.multi_select ?? false,
        steps: steps.length > 0 ? steps : undefined,
      };
    }
    case "questions_resolved": {
      const q = raw.questions_resolved;
      if (!q) return null;
      return {
        ...base,
        kind: "questionsResolved",
        callId: q.call_id ?? "",
        skipped: Boolean(q.skipped),
        answer: q.answer ?? "",
      };
    }
    case "mode_switch_requested": {
      const m = raw.mode_switch_requested;
      if (!m) return null;
      return {
        ...base,
        kind: "modeSwitchRequested",
        callId: m.call_id ?? "",
        targetMode: m.target_mode ?? "",
        reason: m.reason ?? "",
      };
    }
    case "mode_switch_resolved": {
      const m = raw.mode_switch_resolved;
      if (!m) return null;
      return {
        ...base,
        kind: "modeSwitchResolved",
        approved: Boolean(m.approved),
        targetMode: m.target_mode ?? "",
        continuationRunId: m.continuation_run_id ?? "",
      };
    }
    case "budget_limit_reached": {
      const b = raw.budget_limit_reached as
        | { tool_calls_used?: number; max_tool_calls?: number; limit_kind?: number | string }
        | undefined;
      if (!b) return null;
      // WallClock 时 used/max 复用为秒数（daemon 端两值都填墙钟上限）。
      const limitKind =
        b.limit_kind === 3 || b.limit_kind === "BUDGET_LIMIT_KIND_WALL_CLOCK"
          ? "wall"
          : b.limit_kind === 2 || b.limit_kind === "BUDGET_LIMIT_KIND_TURNS"
            ? "turn"
            : "tool";
      return {
        ...base,
        kind: "budgetLimit",
        used: toNumber(b.tool_calls_used),
        max: toNumber(b.max_tool_calls),
        limitKind,
      };
    }
    case "intent_routed": {
      const r = raw.intent_routed;
      if (!r) return null;
      return {
        ...base,
        kind: "intentRouted",
        requestedSurface: r.requested_surface ?? "",
        effectiveSurface: r.effective_surface ?? "",
        intent: r.intent ?? "",
        tier: toNumber(r.tier),
        reasons: r.reasons ?? [],
        suppressRepoTools: Boolean(r.suppress_repo_tools),
      };
    }
    default: {
      const name = which ?? detectAnyPayload(raw);
      if (!name) return null;
      return { ...base, kind: "unknown", payloadName: name, detailJson: stringifyDetail(raw[name]) };
    }
  }
}

export function sideEvidenceFromProto(raw: SideEvidenceMetaProto | undefined | null): SideEvidenceMeta | undefined {
  if (!raw) return undefined;
  const originLabel = raw.origin_label?.trim() ?? "";
  if (!originLabel) return undefined;
  return {
    bundleId: raw.bundle_id ?? "",
    artifactRelPath: raw.artifact_rel_path ?? "",
    totalBytes: toNumber(raw.total_bytes),
    originLabel,
  };
}

const RUN_EVENT_ENVELOPE_FIELDS: ReadonlySet<string> = new Set(["run_id", "event_seq", "timestamp_ms", "payload"]);

/** Any populated top-level field outside the envelope is a payload member (known or not). */
function detectAnyPayload(raw: RunEventProto): string | undefined {
  for (const [key, value] of Object.entries(raw)) {
    if (RUN_EVENT_ENVELOPE_FIELDS.has(key)) continue;
    if (value !== undefined && value !== null) return key;
  }
  return undefined;
}

function stringifyDetail(value: unknown): string {
  let text: string;
  try {
    text = value === undefined ? "" : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text.length > UNKNOWN_DETAIL_MAX_CHARS) {
    return `${text.slice(0, UNKNOWN_DETAIL_MAX_CHARS)}\n… (${text.length - UNKNOWN_DETAIL_MAX_CHARS} more characters)`;
  }
  return text;
}

const PAYLOAD_MEMBERS = [
  "status_changed",
  "assistant_delta",
  "reasoning_finished",
  "tool_args_streaming",
  "tool_started",
  "tool_output_delta",
  "tool_progress",
  "tool_finished",
  "metrics",
  "error",
  "approval_requested",
  "files_changed",
  "context_compacted",
  "memory_written",
  "context_breakdown",
  "tool_result_pruned",
  "checkpoint_restored",
  "subagent_started",
  "subagent_finished",
  "plan_proposed",
  "todos_updated",
  "plan_resolved",
  "model_fallback",
  "mcp_connector_excluded",
  "query_refined",
  "query_clarification_requested",
  "questions_proposed",
  "questions_resolved",
  "mode_switch_requested",
  "mode_switch_resolved",
  "budget_limit_reached",
  "intent_routed",
] as const;

function detectPayload(raw: RunEventProto): string | undefined {
  for (const m of PAYLOAD_MEMBERS) {
    if (raw[m] !== undefined && raw[m] !== null) {
      return m;
    }
  }
  return undefined;
}
