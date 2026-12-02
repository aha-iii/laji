import { timelineToolLabel, toolShortName } from "@laji/client-core/shared/args";
import { isAsyncSubagentSpawnTool, isSpawnSubagentToolName } from "@laji/client-core/shared/subagent-spawn";
import type { RunStatus } from "@laji/client-core/shared/events";
import type {
  AssistantItem,
  ReasoningItem,
  RunItem,
  RunView,
  SubagentItem,
  ToolItem,
} from "@laji/client-core/shared/model";
import { formatDuration, formatTime, shortId } from "./format";
import {
  isSpawnSubagentTool,
  parseSpawnSubagentArgs,
  parseSpawnSubagentOutput,
} from "./subagent-delegate-timeline";

export interface BuildInspectorOptions {
  /** Session runs — used to hydrate child sub-agent timelines from child RunView.items. */
  allRuns?: readonly RunView[];
}

function childTimelineKey(childRunId: string): string {
  return `child:${childRunId.trim()}`;
}

function childPillLabel(item: SubagentItem): string {
  const kind = subagentKindLabel(item.subagentKind);
  const id = shortId(item.childRunId);
  return id ? `${kind} · ${id}` : kind;
}

/** Rail and detail copy: kind id → 中文角色名. */
function subagentKindLabel(kind: string): string {
  const k = kind.trim().toLowerCase();
  if (k === "explore") return "探索";
  if (k === "general") return "通用";
  return kind.trim() || "子任务";
}

function subagentStatusView(status: RunStatus): { status: InspectorStep["status"]; text: string } {
  switch (status) {
    case "completed":
      return { status: "ok", text: "已返回" };
    case "failed":
      return { status: "fail", text: "失败" };
    case "cancelled":
      return { status: "fail", text: "已取消" };
    default:
      return { status: "info", text: "进行中" };
  }
}

/** Labeled lines for the step body. Avoid a raw JSON object — that payload is not readable on the rail. */
function subagentReadableFields(item: SubagentItem, statusText: string): InspectorField[] {
  const task = item.task.trim() || "（未写任务说明）";
  const fields: InspectorField[] = [
    { k: "任务", v: task },
    { k: "类型", v: subagentKindLabel(item.subagentKind) },
    { k: "状态", v: statusText },
    { k: "子任务编号", v: item.childRunId.trim() || "—" },
  ];
  if (item.summaryLen > 0) {
    fields.push({ k: "返回字数", v: `${item.summaryLen} 字` });
  }
  return fields;
}

function subagentStepTitle(item: SubagentItem): string {
  const task = item.task.trim();
  if (task) return task;
  return `交给${subagentKindLabel(item.subagentKind)}`;
}

function findSpawnForSubagent(mergedItems: RunItem[], item: SubagentItem): ToolItem | undefined {
  const childRunId = item.childRunId.trim();
  if (childRunId) {
    const byOutput = mergedItems.find(
      (x): x is ToolItem =>
        x.kind === "tool" &&
        isSpawnSubagentTool(x) &&
        parseSpawnSubagentOutput(x.output)?.trim() === childRunId,
    );
    if (byOutput) return byOutput;
  }
  const kind = item.subagentKind?.trim() ?? "";
  const task = item.task?.trim() ?? "";
  return mergedItems.find((x): x is ToolItem => {
    if (x.kind !== "tool" || !isSpawnSubagentTool(x)) return false;
    const args = parseSpawnSubagentArgs(x.argumentsJson);
    if (kind && (args.kind ?? "") !== kind) return false;
    if (task && (args.task ?? "").trim() !== task) return false;
    return true;
  });
}

function placeholderChildSteps(item: SubagentItem, async: boolean): InspectorStep[] {
  const view = subagentStatusView(item.status);
  const mode = async ? "异步" : "同步";
  return [
    {
      n: 1,
      cls: "info",
      status: view.status,
      statusText: view.text,
      time: "",
      title: subagentStepTitle(item),
      sub: `${subagentKindLabel(item.subagentKind)} · ${mode} · ${view.text}`,
      bind: `子任务 ${shortId(item.childRunId) || item.childRunId}`,
      fields: subagentReadableFields(item, view.text),
      jumpRunKey: "root",
      itemId: item.id,
    },
  ];
}

export type InspectorStepCls = "think" | "tool" | "model" | "info";

export interface InspectorField {
  k: string;
  v: string;
  out?: boolean;
}

export interface InspectorStep {
  n: number;
  cls: InspectorStepCls;
  status: "ok" | "fail" | "info" | "think" | "tool" | "model";
  statusText: string;
  time: string;
  title: string;
  /** When set, render as `ns` + short tool name (prototype tool chip). */
  toolNs?: string;
  toolName?: string;
  sub: string;
  bind: string;
  fields: InspectorField[];
  /** Jump target run key (child pill id). */
  jumpRunKey?: string;
  itemId: string;
}

export interface InspectorLane {
  mode: "sync" | "async";
  title: string;
  runKey: string;
  stepNs: number[];
}

export interface InspectorParallel {
  afterStepN: number;
  lanes: InspectorLane[];
}

export interface InspectorRunPill {
  key: string;
  role: "root" | "child";
  name: string;
  runId: string;
  statusLabel: string;
  badge: "ok" | "sync" | "async" | "running" | "fail";
  stepCount: number;
}

export interface InspectorTimeline {
  key: string;
  pill: InspectorRunPill;
  steps: InspectorStep[];
  parallel?: InspectorParallel;
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function toolNsParts(toolName: string): { ns?: string; name: string } {
  const internal = toolName.startsWith("builtin:") || toolName.startsWith("mcp:")
    ? toolName
    : toolName;
  if (internal.startsWith("builtin:")) {
    return { ns: "builtin:", name: internal.slice("builtin:".length) };
  }
  if (internal.startsWith("mcp:")) {
    return { ns: "mcp:", name: timelineToolLabel(internal) };
  }
  return { name: timelineToolLabel(internal) };
}

/** Prepended from RunView snapshots when older replays lack timeline rows. */
export function mergeLegacyPrepItems(run: RunView): RunItem[] {
  const hasKind = (kind: RunItem["kind"]) => run.items.some((i) => i.kind === kind);
  const prepended: RunItem[] = [];
  if (!hasKind("queryRefined") && run.queryRefined) {
    prepended.push(run.queryRefined);
  }
  if (!hasKind("contextBreakdown") && run.contextBreakdown) {
    prepended.push(run.contextBreakdown);
  }
  return [...prepended, ...run.items];
}

function isPrepPipelineItem(item: RunItem): boolean {
  return (
    item.kind === "queryRefined" ||
    item.kind === "intentRouted" ||
    item.kind === "contextBreakdown" ||
    item.kind === "contextCompacted"
  );
}

function isModelTurnBoundary(item: RunItem): boolean {
  return item.kind === "assistant" || item.kind === "reasoning" || isPrepPipelineItem(item);
}

/** True when a tool row has no preceding assistant/reasoning in this turn (tool-only model response). */
function needsSyntheticModelReturn(items: RunItem[], toolIdx: number): boolean {
  for (let j = toolIdx - 1; j >= 0; j--) {
    const prev = items[j]!;
    if (isPrepPipelineItem(prev)) continue;
    if (prev.kind === "assistant" || prev.kind === "reasoning") return false;
    return true;
  }
  return true;
}

/** Consecutive tool rows belonging to one model turn (until the next non-prep boundary). */
function collectConsecutiveToolBatch(
  items: RunItem[],
  startIdx: number,
): { tools: ToolItem[]; indices: number[] } {
  const tools: ToolItem[] = [];
  const indices: number[] = [];
  for (let j = startIdx; j < items.length; j++) {
    const it = items[j]!;
    if (it.kind === "tool") {
      tools.push(it);
      indices.push(j);
      continue;
    }
    if (isPrepPipelineItem(it)) continue;
    break;
  }
  return { tools, indices };
}

function syntheticModelReturnBundle(tools: ToolItem[]): ModelTurnBundle {
  const primary = tools[0]!;
  return {
    reasoning: [],
    assistant: null,
    toolCallItems: tools,
    consumedEndIdx: -1,
    primaryItemId: primary.id,
  };
}

interface ModelTurnToolCallPreview {
  id: string;
  name: string;
  arguments: unknown;
}

function parseToolArguments(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return raw || {};
  }
}

/** Tool rows planned in the same model turn (after reasoning / assistant anchor). */
function collectFollowingToolItems(items: RunItem[], anchorIndex: number): ToolItem[] {
  const calls: ToolItem[] = [];
  for (let j = anchorIndex + 1; j < items.length; j++) {
    const next = items[j]!;
    if (isModelTurnBoundary(next)) break;
    if (next.kind === "tool") calls.push(next);
  }
  return calls;
}

function toolCallPreviews(tools: ToolItem[]): ModelTurnToolCallPreview[] {
  return tools.map((tool) => ({
    id: tool.callId,
    name: tool.toolName,
    arguments: parseToolArguments(tool.argumentsJson),
  }));
}

interface ModelTurnBundle {
  reasoning: ReasoningItem[];
  assistant: AssistantItem | null;
  toolCallItems: ToolItem[];
  consumedEndIdx: number;
  primaryItemId: string;
}

function collectModelTurn(items: RunItem[], startIdx: number): ModelTurnBundle | null {
  const first = items[startIdx];
  if (first?.kind !== "reasoning" && first?.kind !== "assistant") return null;

  let i = startIdx;
  const reasoning: ReasoningItem[] = [];
  while (i < items.length && items[i]!.kind === "reasoning") {
    reasoning.push(items[i] as ReasoningItem);
    i++;
  }

  let assistant: AssistantItem | null = null;
  if (i < items.length && items[i]!.kind === "assistant") {
    assistant = items[i] as AssistantItem;
    i++;
  }

  if (reasoning.length === 0 && !assistant) return null;

  const anchorIdx = assistant
    ? items.findIndex((x) => x.id === assistant!.id)
    : items.findIndex((x) => x.id === reasoning[reasoning.length - 1]!.id);
  const toolCallItems = collectFollowingToolItems(items, anchorIdx);

  return {
    reasoning,
    assistant,
    toolCallItems,
    consumedEndIdx: i - 1,
    primaryItemId: assistant?.id ?? reasoning[0]!.id,
  };
}

function isFinalAssistantInRun(items: RunItem[], assistant: AssistantItem): boolean {
  const idx = items.findIndex((x) => x.id === assistant.id);
  if (idx < 0) return false;
  if (collectFollowingToolItems(items, idx).length > 0) return false;
  for (let j = idx + 1; j < items.length; j++) {
    if (items[j]!.kind === "assistant") return false;
  }
  return true;
}

function modelReturnTitle(bundle: ModelTurnBundle, items: RunItem[]): string {
  if (bundle.assistant && isFinalAssistantInRun(items, bundle.assistant)) {
    return "模型返回 · 结论";
  }
  return "模型返回";
}

function modelReturnSub(bundle: ModelTurnBundle): string {
  const parts: string[] = [];
  const reasoningText = bundle.reasoning.map((r) => r.text).join("").trim();
  if (reasoningText) parts.push("reasoning");
  const assistantText = bundle.assistant?.text.trim() ?? "";
  if (assistantText) parts.push(assistantText.slice(0, 120));
  if (bundle.toolCallItems.length > 0) {
    parts.push(`tool_calls ×${bundle.toolCallItems.length}`);
  }
  return parts.join(" · ") || "model turn";
}

function mapModelReturn(bundle: ModelTurnBundle, items: RunItem[], n: number): InspectorStep {
  const reasoningText = bundle.reasoning.map((r) => r.text).join("");
  const assistantText = bundle.assistant?.text ?? "";
  const toolPreviews = toolCallPreviews(bundle.toolCallItems);
  const fields: InspectorField[] = [];

  if (reasoningText.trim()) {
    fields.push({ k: "思考原文", v: reasoningText, out: true });
  }
  if (assistantText.trim()) {
    fields.push({ k: "正文", v: assistantText, out: true });
  }
  if (toolPreviews.length > 0) {
    fields.push({
      k: "模型返回 · tool_calls",
      v: JSON.stringify(toolPreviews, null, 2),
      out: true,
    });
  }

  const hasToolCalls = bundle.toolCallItems.length > 0;
  const hasReasoningOnly = reasoningText.trim().length > 0 && !assistantText.trim() && !hasToolCalls;
  // All model-return steps share the same rail color (purple / think), including final answer.
  const cls: InspectorStepCls = "think";
  const status: InspectorStep["status"] = "think";

  let jumpRunKey: string | undefined;
  if (bundle.toolCallItems.length === 1) {
    const only = bundle.toolCallItems[0]!;
    if (isSpawnSubagentToolName(only.toolName)) {
      const out = parseSpawnSubagentOutput(only.output)?.trim();
      if (out) jumpRunKey = childTimelineKey(out);
    }
  }

  const bindParts = [
    ...bundle.reasoning.map((r) => `reasoning · ${r.id}`),
    ...(bundle.assistant ? [`assistant · ${bundle.assistant.id}`] : []),
    ...bundle.toolCallItems.map((t) => `call_id=${t.callId}`),
  ];

  const startedAtMs = bundle.reasoning[0]?.startedAtMs
    ?? (bundle.assistant && "startedAtMs" in bundle.assistant
      ? (bundle.assistant as { startedAtMs?: number }).startedAtMs
      : undefined);

  return {
    n,
    cls,
    status,
    statusText: hasReasoningOnly ? "REASONING" : "MODEL TURN",
    time: typeof startedAtMs === "number" ? formatTime(startedAtMs) : "",
    title: modelReturnTitle(bundle, items),
    sub: modelReturnSub(bundle),
    bind: bindParts.join(" · ") || `model-return · ${bundle.primaryItemId}`,
    fields,
    jumpRunKey,
    itemId: bundle.primaryItemId,
  };
}

function isAsyncSpawn(tool: ToolItem): boolean {
  if (isAsyncSubagentSpawnTool(tool.toolName)) return true;
  try {
    const raw = JSON.parse(tool.argumentsJson) as { mode?: string };
    return raw.mode === "async";
  } catch {
    return false;
  }
}

function inspectorStepCallIds(step: InspectorStep): string[] {
  return [...step.bind.matchAll(/call_id=([^\s·]+)/g)].map((m) => m[1]!);
}

/** Keep fork anchors pointing at the same cards after TO MODEL insert renumbers `n`. */
export function remapInspectorParallel(
  parallel: InspectorParallel | undefined,
  previousSteps: InspectorStep[],
  nextSteps: InspectorStep[],
): InspectorParallel | undefined {
  if (!parallel) return undefined;
  const idByOldN = new Map(previousSteps.map((s) => [s.n, s.itemId]));
  const nById = new Map(nextSteps.map((s) => [s.itemId, s.n]));
  const remapN = (n: number): number => {
    const id = idByOldN.get(n);
    if (!id) return n;
    return nById.get(id) ?? n;
  };
  return {
    afterStepN: remapN(parallel.afterStepN),
    lanes: parallel.lanes.map((lane) => ({
      ...lane,
      stepNs: lane.stepNs.map(remapN),
    })),
  };
}

function mapItem(item: RunItem, n: number): InspectorStep | null {
  const time = "";
  switch (item.kind) {
    case "tool": {
      const parts = toolNsParts(item.toolName);
      const spawn = isSpawnSubagentToolName(item.toolName);
      const status =
        item.state === "ok" ? "ok" : item.state === "failed" ? "fail" : "tool";
      const statusText =
        item.state === "ok"
          ? `ok${item.durationMs != null ? ` · ${formatDuration(item.durationMs)}` : ""}`
          : item.state === "failed"
            ? "failed"
            : item.state;
      const fields: InspectorField[] = [
        { k: "入参", v: prettyJson(item.argumentsJson || "{}") },
      ];
      if (item.output) fields.push({ k: "结果", v: item.output, out: true });
      if (spawn) {
        const args = parseSpawnSubagentArgs(item.argumentsJson);
        return {
          n,
          cls: "think",
          status: "think",
          statusText: "MODEL TURN",
          time,
          title: "模型返回 · 决定委派子 Agent",
          sub: `${toolShortName(item.toolName)} · ${args.kind ?? "subagent"}${args.task ? ` · ${args.task.slice(0, 80)}` : ""}`,
          bind: `call_id=${item.callId}`,
          fields: [{ k: "模型返回 · tool_call", v: prettyJson(item.argumentsJson || "{}") }],
          jumpRunKey: (() => {
            const out = parseSpawnSubagentOutput(item.output)?.trim();
            return out ? childTimelineKey(out) : undefined;
          })(),
          itemId: item.id,
        };
      }
      return {
        n,
        cls: "tool",
        status,
        statusText,
        time,
        title: parts.name,
        toolNs: parts.ns,
        toolName: parts.name,
        sub: `执行 · ${item.callId}`,
        bind: `call_id=${item.callId}`,
        fields,
        itemId: item.id,
      };
    }
    case "toolResultPruned":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "PROCESS",
        time,
        title: "结果处理",
        sub: `tool_result_pruned · ${item.charsBefore} → ${item.charsAfter}`,
        bind: `call_id=${item.callId}`,
        fields: [
          {
            k: "处理结果",
            out: true,
            v: JSON.stringify(
              {
                call_id: item.callId,
                chars_before: item.charsBefore,
                chars_after: item.charsAfter,
                original_hash: item.originalHash,
              },
              null,
              2,
            ),
          },
        ],
        itemId: item.id,
      };
    case "contextCompacted":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "COMPACT",
        time,
        title: "上下文压缩",
        sub: `${item.beforeTokens} → ${item.afterTokens} tokens`,
        bind: `contextCompacted · ${item.id}`,
        fields: [
          {
            k: "压缩",
            out: true,
            v: JSON.stringify(
              {
                tokens_before: item.beforeTokens,
                tokens_after: item.afterTokens,
                messages_before: item.messagesBefore,
                messages_after: item.messagesAfter,
                summarized_by_model: item.summarizedByModel,
              },
              null,
              2,
            ),
          },
        ],
        itemId: item.id,
      };
    case "queryRefined":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "QUERY",
        time,
        title: "查询改写",
        sub: item.searchQueries.slice(0, 2).join(" · ") || "queryRefined",
        bind: `queryRefined · ${item.id}`,
        fields: [
          ...(item.searchQueries.length
            ? [{ k: "search_queries", v: item.searchQueries.join("\n") }]
            : []),
          ...(item.intent ? [{ k: "intent", v: item.intent }] : []),
          { k: "by_model", v: String(item.byModel) },
        ],
        itemId: item.id,
      };
    case "intentRouted":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "INTENT",
        time,
        title: "意图识别",
        sub: `${item.requestedSurface} → ${item.effectiveSurface}`,
        bind: `intentRouted · ${item.id}`,
        fields: [
          { k: "requested_surface", v: item.requestedSurface },
          { k: "effective_surface", v: item.effectiveSurface },
          { k: "intent", v: item.intent },
          { k: "tier", v: String(item.tier) },
          ...(item.reasons.length ? [{ k: "reasons", v: item.reasons.join(", ") }] : []),
          { k: "suppress_repo_tools", v: String(item.suppressRepoTools) },
        ],
        itemId: item.id,
      };
    case "contextBreakdown":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "CONTEXT",
        time,
        title: "上下文处理 · 组装本回合输入",
        sub: `${item.requestPressureTokens} tokens`,
        bind: `contextBreakdown · ${item.id}`,
        fields: [
          {
            k: "ContextBreakdown",
            out: true,
            v: JSON.stringify(
              {
                static_prefix_tokens: item.staticPrefixTokens,
                dynamic_context_tokens: item.dynamicContextTokens,
                history_tokens: item.historyTokens,
                request_pressure_tokens: item.requestPressureTokens,
                max_context_tokens: item.maxContextTokens,
                pressure_ratio: item.pressureRatio,
                estimated_from_provider: item.estimatedFromProvider,
              },
              null,
              2,
            ),
          },
        ],
        itemId: item.id,
      };
    case "subagent": {
      const view = subagentStatusView(item.status);
      const kind = subagentKindLabel(item.subagentKind);
      return {
        n,
        cls: "info",
        status: view.status,
        statusText: view.text,
        time,
        title: subagentStepTitle(item),
        sub: `${kind} · ${view.text}`,
        bind: `子任务 ${shortId(item.childRunId) || item.childRunId}`,
        fields: subagentReadableFields(item, view.text),
        jumpRunKey: item.childRunId.trim() ? childTimelineKey(item.childRunId) : undefined,
        itemId: item.id,
      };
    }
    case "plan":
      return {
        n,
        cls: "info",
        status: "info",
        statusText: "PLAN",
        time,
        title: "计划",
        sub: item.decision,
        bind: `plan · ${item.callId}`,
        fields: [{ k: "计划", v: item.planMarkdown, out: true }],
        itemId: item.id,
      };
    case "error":
      return {
        n,
        cls: "info",
        status: "fail",
        statusText: "ERROR",
        time,
        title: item.code || "错误",
        sub: item.message,
        bind: `error · ${item.id}`,
        fields: [{ k: "错误", v: `${item.code}: ${item.message}`, out: true }],
        itemId: item.id,
      };
    default:
      return null;
  }
}

function statusBadge(run: RunView): InspectorRunPill["badge"] {
  if (run.status === "completed") return "ok";
  if (run.status === "failed") return "fail";
  if (run.status === "cancelled") return "fail";
  return "running";
}

function statusLabel(run: RunView): string {
  return run.status;
}

function buildRunSteps(run: RunView): {
  steps: InspectorStep[];
  parallel?: InspectorParallel;
  mergedItems: RunItem[];
} {
  const mergedItems = mergeLegacyPrepItems(run);
  const steps: InspectorStep[] = [];
  const itemIndex: { item: RunItem; stepN: number }[] = [];
  const consumed = new Set<number>();
  const spawnToolsInModelReturn = new Set<string>();
  const syntheticModelReturnAt = new Set<number>();

  for (let i = 0; i < mergedItems.length; i++) {
    if (consumed.has(i)) continue;
    const item = mergedItems[i]!;

    if (
      item.kind === "tool" &&
      needsSyntheticModelReturn(mergedItems, i) &&
      !syntheticModelReturnAt.has(i)
    ) {
      const batch = collectConsecutiveToolBatch(mergedItems, i);
      if (batch.tools.length > 0) {
        for (const idx of batch.indices) syntheticModelReturnAt.add(idx);
        const step = mapModelReturn(syntheticModelReturnBundle(batch.tools), mergedItems, steps.length + 1);
        steps.push(step);
        for (const tool of batch.tools) {
          if (isSpawnSubagentToolName(tool.toolName)) spawnToolsInModelReturn.add(tool.id);
        }
      }
    }

    if (item.kind === "reasoning" || item.kind === "assistant") {
      const bundle = collectModelTurn(mergedItems, i);
      if (bundle) {
        for (let j = i; j <= bundle.consumedEndIdx; j++) consumed.add(j);
        for (const tool of bundle.toolCallItems) {
          if (isSpawnSubagentToolName(tool.toolName)) spawnToolsInModelReturn.add(tool.id);
        }
        const step = mapModelReturn(bundle, mergedItems, steps.length + 1);
        steps.push(step);
        for (let j = i; j <= bundle.consumedEndIdx; j++) {
          itemIndex.push({ item: mergedItems[j]!, stepN: step.n });
        }
        continue;
      }
    }

    if (item.kind === "tool" && isSpawnSubagentTool(item) && spawnToolsInModelReturn.has(item.id)) {
      continue;
    }

    const step = mapItem(item, steps.length + 1);
    if (!step) continue;
    if (!step.time && "startedAtMs" in item && typeof (item as { startedAtMs?: number }).startedAtMs === "number") {
      step.time = formatTime((item as { startedAtMs: number }).startedAtMs);
    }
    steps.push(step);
    itemIndex.push({ item, stepN: step.n });
  }

  let parallel: InspectorParallel | undefined;
  const subRows: { stepN: number; row: SubagentItem }[] = [];
  const spawnStepByChild = new Map<string, number>();
  for (const { item, stepN } of itemIndex) {
    if (item.kind === "tool" && isSpawnSubagentTool(item)) {
      const childId = parseSpawnSubagentOutput(item.output)?.trim();
      if (childId) spawnStepByChild.set(childId, stepN);
    }
    if (item.kind === "subagent") {
      subRows.push({ stepN, row: item });
    }
  }
  // Prototype rail: fork after the shared「模型返回 · 决定委派」when 2+ children leave.
  // Spawn tools folded into that model-return never enter itemIndex, so do not require them.
  if (subRows.length >= 2) {
    const lanes: InspectorLane[] = subRows.map(({ stepN, row }) => {
      const spawn = findSpawnForSubagent(mergedItems, row);
      const async = spawn ? isAsyncSpawn(spawn) : false;
      const spawnStepN = spawnStepByChild.get(row.childRunId.trim());
      const stepNs = spawnStepN != null && spawnStepN !== stepN ? [stepN, spawnStepN].sort((a, b) => a - b) : [stepN];
      return {
        mode: async ? "async" : "sync",
        title: childPillLabel(row),
        runKey: childTimelineKey(row.childRunId),
        stepNs,
      };
    });
    const laneNs = new Set(lanes.flatMap((l) => l.stepNs));
    const firstLaneN = Math.min(...laneNs);
    const spawnCallIds = new Set(
      mergedItems
        .filter((x): x is ToolItem => x.kind === "tool" && isSpawnSubagentTool(x))
        .map((t) => t.callId),
    );
    const spawnDecision = steps.find(
      (s) =>
        s.n < firstLaneN &&
        !laneNs.has(s.n) &&
        (s.title.includes("决定委派") || inspectorStepCallIds(s).some((id) => spawnCallIds.has(id))),
    );
    const fallback = [...steps].reverse().find((s) => s.n < firstLaneN && !laneNs.has(s.n));
    const afterStepN = spawnDecision?.n ?? fallback?.n ?? 0;
    if (afterStepN > 0) {
      parallel = { afterStepN, lanes };
    }
  }

  return { steps, parallel, mergedItems };
}

function buildChildTimeline(
  item: SubagentItem,
  parentItems: RunItem[],
  allRuns: readonly RunView[],
): InspectorTimeline {
  const childRunId = item.childRunId.trim();
  const key = childTimelineKey(childRunId);
  const spawn = findSpawnForSubagent(parentItems, item);
  const async = spawn ? isAsyncSpawn(spawn) : false;
  const childRun = allRuns.find((r) => r.runId === childRunId) ?? null;
  const steps =
    childRun && childRun.items.length > 0
      ? buildRunSteps(childRun).steps
      : placeholderChildSteps(item, async);

  return {
    key,
    pill: {
      key,
      role: "child",
      name: childPillLabel(item),
      runId: childRunId,
      statusLabel: childRun ? statusLabel(childRun) : item.status,
      badge: async ? "async" : "sync",
      stepCount: steps.length,
    },
    steps,
  };
}

/** Build ROOT timeline + child pills from the active RunView (prototype Runs layout). */
export function buildInspectorTimelines(
  run: RunView | null,
  sessionId: string,
  options: BuildInspectorOptions = {},
): InspectorTimeline[] {
  const allRuns = options.allRuns ?? [];

  if (!run) {
    return [
      {
        key: "root",
        pill: {
          key: "root",
          role: "root",
          name: "Session",
          runId: sessionId,
          statusLabel: "—",
          badge: "running",
          stepCount: 0,
        },
        steps: [],
      },
    ];
  }

  const { steps, parallel, mergedItems } = buildRunSteps(run);

  const root: InspectorTimeline = {
    key: "root",
    pill: {
      key: "root",
      role: "root",
      name: "Turn",
      runId: run.runId || sessionId,
      statusLabel: statusLabel(run),
      badge: statusBadge(run),
      stepCount: steps.length,
    },
    steps,
    parallel,
  };

  const children: InspectorTimeline[] = [];
  const seen = new Set<string>();
  for (const item of mergedItems) {
    if (item.kind !== "subagent") continue;
    const childRunId = item.childRunId.trim();
    if (!childRunId) continue;
    const key = childTimelineKey(childRunId);
    if (seen.has(key)) continue;
    seen.add(key);
    children.push(buildChildTimeline(item, mergedItems, allRuns));
  }

  return [root, ...children];
}
