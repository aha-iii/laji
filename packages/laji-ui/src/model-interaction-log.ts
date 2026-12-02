import type { RunView } from "@laji/client-core/shared/model";
import type { ModelInteractionRecord } from "@laji/client-core/shared/model-interaction-log";
import {
  classifyModelRequestMessages,
  splitMemoryFromDynamicContextMessages,
} from "@laji/client-core/shared/model-interaction-log";

export type {
  ModelInteractionContentPart,
  ModelInteractionMessage,
  ModelInteractionRecord,
  ModelInteractionRequest,
  ModelInteractionTool,
  ModelInteractionsLoadResult,
} from "@laji/client-core/shared/model-interaction-log";

export {
  classifyModelRequestMessages,
  parseModelInteractionJsonl,
  sessionModelLogBasename,
  splitMemoryFromDynamicContextMessages,
} from "@laji/client-core/shared/model-interaction-log";
export type { SplitDynamicContextMemory } from "@laji/client-core/shared/model-interaction-log";

import { formatTime } from "./format";
import {
  remapInspectorParallel,
  type InspectorField,
  type InspectorParallel,
  type InspectorStep,
} from "./session-inspector-model";

const MAX_FIELD_CHARS = 256 * 1024;

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function clipField(text: string): string {
  if (text.length <= MAX_FIELD_CHARS) return text;
  const head = Math.floor((MAX_FIELD_CHARS - 80) / 2);
  const tail = MAX_FIELD_CHARS - 80 - head;
  return `${text.slice(0, head)}\n\n[… 已截断；完整内容见 model-interactions JSONL …]\n\n${text.slice(-tail)}`;
}

export function modelInteractionToFields(record: ModelInteractionRecord): InspectorField[] {
  const { staticSystem, dynamicContext, history, media } = classifyModelRequestMessages(
    record.request.messages,
  );
  const fields: InspectorField[] = [
    { k: "request.model", v: clipField(pretty(record.request.model)) },
  ];

  if (staticSystem.length > 0) {
    fields.push({
      k: "Static system",
      v: clipField(pretty(staticSystem)),
      out: true,
    });
  }
  if (dynamicContext.length > 0) {
    const memory = splitMemoryFromDynamicContextMessages(dynamicContext);
    if (memory.semanticRecall) {
      fields.push({
        k: "记忆 · 长期事实（recall / mens0）",
        v: clipField(memory.semanticRecall),
        out: true,
      });
    }
    if (memory.sessionSummaries) {
      fields.push({
        k: "记忆 · 其它 Session 摘要",
        v: clipField(memory.sessionSummaries),
        out: true,
      });
    }
    if (memory.otherDynamic) {
      fields.push({
        k: "Dynamic context（非记忆）",
        v: clipField(memory.otherDynamic),
        out: true,
      });
    }
    if (!memory.semanticRecall && !memory.sessionSummaries && !memory.otherDynamic) {
      fields.push({
        k: "Dynamic context",
        v: clipField(pretty(dynamicContext)),
        out: true,
      });
    }
  }
  if (history.length > 0) {
    fields.push({
      k: "对话历史",
      v: clipField(pretty(history)),
      out: true,
    });
  }

  const toolNames = record.request.tools.map((t) => t.name);
  fields.push({
    k: "request.tools（可见工具表）",
    v: clipField(
      pretty(
        record.request.tools.length > 0
          ? record.request.tools
          : toolNames,
      ),
    ),
    out: true,
  });

  if (media.length > 0) {
    fields.push({
      k: "图片 / 媒体",
      v: clipField(
        pretty(
          media.map(({ role, part }) => ({
            role,
            type: part.type,
            mime_type: part.mime_type,
            source: part.source,
            path: part.path,
            data_len: part.data?.length ?? 0,
          })),
        ),
      ),
      out: true,
    });
  }

  return fields;
}

export function isModelReturnInspectorStep(step: InspectorStep): boolean {
  if (!step.title.startsWith("模型返回")) return false;
  return !step.title.includes("决定委派");
}

/** Per-call usage from `LoggingModelClient` `Done { usage }` (snake_case TokenUsage). */
export interface ModelResponseUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  estimated: boolean;
  cached: boolean;
}

export interface ModelResponseMeta {
  usage: ModelResponseUsage | null;
  latencyMs: number | null;
  error: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toUint(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Read response-side usage / latency / error from one JSONL record. */
export function extractModelResponseMeta(record: ModelInteractionRecord): ModelResponseMeta {
  const latencyMs =
    record.response && typeof record.response.latency_ms === "number" && record.response.latency_ms > 0
      ? record.response.latency_ms
      : null;
  let usage: ModelResponseUsage | null = null;
  let error: string | null = null;
  for (const chunk of record.response?.chunks ?? []) {
    const c = asRecord(chunk);
    if (!c) continue;
    if (c.type === "done") {
      const raw = asRecord(c.usage);
      if (raw) {
        usage = {
          input_tokens: toUint(raw.input_tokens),
          output_tokens: toUint(raw.output_tokens),
          cache_read_tokens: toUint(raw.cache_read_tokens),
          estimated: raw.estimated === true,
          cached: raw.cached === true,
        };
      }
    }
    if (c.type === "error" && typeof c.message === "string" && c.message.trim()) {
      error = c.message;
    }
  }
  return { usage, latencyMs, error };
}

const USAGE_FIELD_KEY = "用量";

export function modelResponseMetaToFields(meta: ModelResponseMeta): InspectorField[] {
  const fields: InspectorField[] = [];
  const payload: Record<string, unknown> = {};
  if (meta.usage) {
    payload.input_tokens = meta.usage.input_tokens;
    payload.output_tokens = meta.usage.output_tokens;
    payload.cache_read_tokens = meta.usage.cache_read_tokens;
    if (meta.usage.estimated) payload.estimated = true;
    if (meta.usage.cached) payload.cached = true;
  }
  if (meta.latencyMs != null) payload.latency_ms = meta.latencyMs;
  if (Object.keys(payload).length > 0) {
    fields.push({ k: USAGE_FIELD_KEY, v: pretty(payload), out: true });
  }
  if (meta.error) {
    fields.push({ k: "模型错误", v: meta.error, out: true });
  }
  return fields;
}

function stepHasUsageField(step: InspectorStep): boolean {
  return step.fields.some((f) => f.k === USAGE_FIELD_KEY);
}

function appendFields(step: InspectorStep, extra: InspectorField[]): InspectorStep {
  if (extra.length === 0) return step;
  const keys = new Set(step.fields.map((f) => f.k));
  const add = extra.filter((f) => !keys.has(f.k));
  if (add.length === 0) return step;
  return { ...step, fields: [...step.fields, ...add] };
}

function findModelReturnForRecord(
  steps: InspectorStep[],
  anchor: number,
  record: ModelInteractionRecord,
): number | null {
  if (anchor < steps.length && isModelReturnInspectorStep(steps[anchor]!)) {
    return anchor;
  }
  const ids = new Set(responseToolCallIds(record));
  if (ids.size === 0) return null;
  const start = Math.min(anchor, steps.length - 1);
  for (let i = start; i >= 0; i--) {
    if (isModelReturnInspectorStep(steps[i]!) && stepCallIds(steps[i]!).some((id) => ids.has(id))) {
      return i;
    }
  }
  return null;
}

/** Attach this call's Done.usage onto the paired「模型返回」step. */
export function attachModelReturnUsage(
  steps: InspectorStep[],
  records: ModelInteractionRecord[],
  anchors: number[],
): InspectorStep[] {
  const out = steps.map((step) => ({ ...step, fields: [...step.fields] }));
  for (let r = 0; r < records.length; r++) {
    const target = findModelReturnForRecord(out, anchors[r] ?? 0, records[r]!);
    if (target == null) continue;
    const extra = modelResponseMetaToFields(extractModelResponseMeta(records[r]!)).map((f) =>
      f.k === USAGE_FIELD_KEY && stepHasUsageField(out[target]!)
        ? { ...f, k: `${USAGE_FIELD_KEY} · seq=${records[r]!.seq}` }
        : f,
    );
    out[target] = appendFields(out[target]!, extra);
  }
  return out;
}

/** When a「模型返回」has no per-call usage, attach run-level totals so later inspection still shows them. */
export function attachRunUsageFallback(
  steps: InspectorStep[],
  usage:
    | {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        wallMs?: number;
      }
    | null
    | undefined,
): InspectorStep[] {
  if (!usage) return steps;
  if (usage.inputTokens <= 0 && usage.outputTokens <= 0 && usage.cacheReadTokens <= 0) {
    return steps;
  }
  const payload: Record<string, unknown> = {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_tokens: usage.cacheReadTokens,
    scope: "run_total",
  };
  if (usage.wallMs && usage.wallMs > 0) payload.wall_ms = usage.wallMs;
  return steps.map((step) => {
    if (!isModelReturnInspectorStep(step) || stepHasUsageField(step)) return step;
    return appendFields(step, [{ k: USAGE_FIELD_KEY, out: true, v: pretty(payload) }]);
  });
}

export interface ParsedStepUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  latencyMs: number | null;
  scope: "call" | "run_total";
}

/** Read the 用量 field attached to a「模型返回」step (per-call JSONL or run_total fallback). */
export function parseStepUsage(step: InspectorStep): ParsedStepUsage | null {
  const field = step.fields.find((f) => f.k === USAGE_FIELD_KEY || f.k.startsWith(`${USAGE_FIELD_KEY} ·`));
  if (!field) return null;
  try {
    const raw = asRecord(JSON.parse(field.v));
    if (!raw) return null;
    const latency = toUint(raw.latency_ms) || toUint(raw.wall_ms);
    return {
      inputTokens: toUint(raw.input_tokens),
      outputTokens: toUint(raw.output_tokens),
      cacheReadTokens: toUint(raw.cache_read_tokens),
      latencyMs: latency > 0 ? latency : null,
      scope: raw.scope === "run_total" ? "run_total" : "call",
    };
  } catch {
    return null;
  }
}

export function buildToModelStep(record: ModelInteractionRecord, n: number): InspectorStep {
  return {
    n,
    cls: "model",
    status: "info",
    statusText: "TO MODEL",
    time: record.ts_ms > 0 ? formatTime(record.ts_ms) : "",
    title: "发给模型的数据",
    sub: "",
    bind: `model-interactions · seq=${record.seq} · run_id=${record.run_id}`,
    fields: modelInteractionToFields(record),
    itemId: `to-model:${record.run_id}:${record.seq}`,
  };
}

/** Event-stream snapshot when model-interactions JSONL is unavailable. */
export function buildToModelRunFallbackFields(run: RunView | null | undefined): InspectorField[] {
  if (!run) return [];
  const fields: InspectorField[] = [];
  const prompt = run.prompt?.trim();
  if (prompt) {
    fields.push({ k: "用户 prompt", v: clipField(prompt) });
  }
  if (run.queryRefined) {
    fields.push({
      k: "QueryRefined",
      out: true,
      v: clipField(JSON.stringify(run.queryRefined, null, 2)),
    });
  }
  if (run.contextBreakdown) {
    const cb = run.contextBreakdown;
    fields.push({
      k: "ContextBreakdown（事件流快照）",
      out: true,
      v: clipField(
        JSON.stringify(
          {
            static_prefix_tokens: cb.staticPrefixTokens,
            dynamic_context_tokens: cb.dynamicContextTokens,
            history_tokens: cb.historyTokens,
            request_pressure_tokens: cb.requestPressureTokens,
            max_context_tokens: cb.maxContextTokens,
            pressure_ratio: cb.pressureRatio,
            estimated_from_provider: cb.estimatedFromProvider,
          },
          null,
          2,
        ),
      ),
    });
  }
  return fields;
}

/** Placeholder TO MODEL card when JSONL is missing, unreadable, or still loading. */
export function buildToModelUnavailableStep(
  n: number,
  turnIndex: number,
  reason: string,
  logPath?: string | null,
  fallbackFields: InspectorField[] = [],
): InspectorStep {
  const fields: InspectorField[] = [{ k: "读取状态", v: reason, out: true }];
  if (logPath) {
    fields.push({ k: "日志路径", v: logPath });
  }
  if (fallbackFields.length > 0) {
    fields.push(...fallbackFields);
  }
  return {
    n,
    cls: "model",
    status: "info",
    statusText: "TO MODEL",
    time: "",
    title: "发给模型的数据",
    sub: "",
    bind: `model-interactions · unavailable · turn=${turnIndex}`,
    fields,
    itemId: `to-model:unavailable:${turnIndex}`,
  };
}

function modelReturnStepIndexes(steps: InspectorStep[]): number[] {
  return steps
    .map((step, index) => (isModelReturnInspectorStep(step) ? index : -1))
    .filter((index) => index >= 0);
}

function responseToolCallIds(record: ModelInteractionRecord): string[] {
  const ids: string[] = [];
  for (const chunk of record.response?.chunks ?? []) {
    if (chunk === null || typeof chunk !== "object") continue;
    const c = chunk as { type?: unknown; id?: unknown };
    if (c.type === "tool_call" && typeof c.id === "string" && c.id !== "") ids.push(c.id);
  }
  return ids;
}

function stepCallIds(step: InspectorStep): string[] {
  return [...step.bind.matchAll(/call_id=([^\s·]+)/g)].map((m) => m[1]!);
}

/**
 * Insert each TO MODEL card before the step its response produced.
 *
 * Tool-call-only replies have no「模型返回」step (no text / reasoning), so positional pairing
 * drifts and piles leftovers after the final answer. Anchor order:
 * 1. response `tool_call.id` ↔ step `bind` `call_id=` (first matching step);
 * 2. text-only reply → next unused「模型返回」step after the previous anchor;
 * 3. no anchor (e.g. compaction call) → right after the previous record's card.
 * Anchors are monotonic in `seq` so cards never jump backwards.
 */
export function mergeToModelSteps(
  steps: InspectorStep[],
  records: ModelInteractionRecord[],
): InspectorStep[] {
  if (records.length === 0) return steps;

  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const modelReturnIndexes = modelReturnStepIndexes(steps);
  const firstStepByCallId = new Map<string, number>();
  steps.forEach((step, index) => {
    for (const id of stepCallIds(step)) {
      if (!firstStepByCallId.has(id)) firstStepByCallId.set(id, index);
    }
  });

  const anchors: number[] = [];
  const usedModelReturns = new Set<number>();
  let lastAnchor = 0;
  for (const record of sorted) {
    let anchor: number | undefined;
    const byCall = responseToolCallIds(record)
      .map((id) => firstStepByCallId.get(id))
      .filter((i): i is number => i !== undefined && i >= lastAnchor);
    if (byCall.length > 0) {
      anchor = Math.min(...byCall);
    } else {
      anchor = modelReturnIndexes.find((i) => i >= lastAnchor && !usedModelReturns.has(i));
    }
    if (anchor === undefined) anchor = lastAnchor;
    if (modelReturnIndexes.includes(anchor)) usedModelReturns.add(anchor);
    anchors.push(anchor);
    lastAnchor = anchor;
  }

  const enriched = attachModelReturnUsage(steps, sorted, anchors);

  const out: InspectorStep[] = [];
  let recordIdx = 0;
  for (let i = 0; i <= enriched.length; i++) {
    while (recordIdx < sorted.length && anchors[recordIdx] === i) {
      out.push(buildToModelStep(sorted[recordIdx]!, out.length + 1));
      recordIdx += 1;
    }
    if (i < enriched.length) out.push(enriched[i]!);
  }

  return renumberInspectorSteps(out);
}

/** Insert placeholder TO MODEL cards (one per model-return step) with an in-card status message. */
export function mergeToModelPlaceholderSteps(
  steps: InspectorStep[],
  reason: string,
  logPath?: string | null,
  fallbackFields: InspectorField[] = [],
): InspectorStep[] {
  const modelReturnIndexes = modelReturnStepIndexes(steps);
  if (modelReturnIndexes.length === 0) return steps;

  const out: InspectorStep[] = [];
  let turnIndex = 0;

  for (let i = 0; i < steps.length; i++) {
    if (modelReturnIndexes.includes(i)) {
      turnIndex += 1;
      out.push(
        buildToModelUnavailableStep(out.length + 1, turnIndex, reason, logPath, fallbackFields),
      );
    }
    out.push(steps[i]!);
  }

  return renumberInspectorSteps(out);
}

function renumberInspectorSteps(steps: InspectorStep[]): InspectorStep[] {
  return steps.map((step, index) => ({ ...step, n: index + 1 }));
}

export interface ModelInteractionsMergeOptions {
  runId?: string | null;
  /** When false, skip TO MODEL merge (host did not wire loadModelInteractions). */
  mergeEnabled?: boolean;
  records?: ModelInteractionRecord[];
  /** Show placeholder TO MODEL cards with this message inside each card. */
  unavailableReason?: string | null;
  logPath?: string | null;
  /** Appended when JSONL is unavailable (RunView snapshot). */
  fallbackFields?: InspectorField[];
  /** Run-level usage when JSONL has no per-call `Done.usage`. */
  runUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    wallMs?: number;
  } | null;
}

export function mergeTimelinesWithModelInteractions<
  T extends {
    key: string;
    steps: InspectorStep[];
    pill: { stepCount: number };
    parallel?: InspectorParallel;
  },
>(timelines: T[], options: ModelInteractionsMergeOptions): T[] {
  if (!options.mergeEnabled || !options.runId) {
    return timelines.map((tl) => {
      if (tl.key !== "root") return tl;
      const steps = attachRunUsageFallback(tl.steps, options.runUsage);
      if (steps === tl.steps) return tl;
      return {
        ...tl,
        steps,
        parallel: remapInspectorParallel(tl.parallel, tl.steps, steps),
        pill: { ...tl.pill, stepCount: steps.length },
      };
    });
  }

  const forRun = (options.records ?? []).filter((r) => r.run_id === options.runId);
  const reason = options.unavailableReason?.trim() ?? "";

  return timelines.map((tl) => {
    if (tl.key !== "root") return tl;

    let steps: InspectorStep[];
    if (forRun.length > 0) {
      steps = mergeToModelSteps(tl.steps, forRun);
    } else if (reason) {
      steps = mergeToModelPlaceholderSteps(
        tl.steps,
        reason,
        options.logPath,
        options.fallbackFields ?? [],
      );
    } else {
      steps = tl.steps;
    }
    steps = attachRunUsageFallback(steps, options.runUsage);

    return {
      ...tl,
      steps,
      parallel: remapInspectorParallel(tl.parallel, tl.steps, steps),
      pill: { ...tl.pill, stepCount: steps.length },
    };
  });
}
