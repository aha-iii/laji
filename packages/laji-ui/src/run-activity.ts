import type { MessageKey, WebviewI18n } from "./i18n";
// Aggregate a run's timeline into Cursor-style activity chips (thinking, reads, edits).

import { summarizeArgs, toolCategory, toolDisplayLabel, toolTargetPath } from "@laji/client-core/shared/args";
import type { TodoEntry } from "@laji/client-core/shared/events";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import { planApprovesWithExecution } from "@laji/client-core/shared/plan-merge";
import type { PlanItem, RunView } from "@laji/client-core/shared/model";
import { latestUpdateTodosFromItems, pickBestTodoSnapshot } from "./todo-panel-data";
import type { StreamBlock } from "./activity-stream-group";

export type TimelineStepKind =
  | "reasoning"
  | "tool"
  | "plan"
  | "assistant"
  | "error"
  | "filesChanged"
  | "contextCompacted";

export interface TimelineStep {
  id: string;
  kind: TimelineStepKind;
  label: string;
  detail?: string;
  path?: string;
  state?: "running" | "ok" | "failed" | "awaiting" | "pending";
  toolName?: string;
  preview?: string;
  argumentsJson?: string;
  callId?: string;
  /** Assistant segments before the final answer. */
  assistantPhase?: "interim" | "final";
  /** Context compaction: token counts for timeline detail. */
  beforeTokens?: number;
  afterTokens?: number;
  summarizedByModel?: boolean;
}

export interface RunActivitySummary {
  /** Model streamed reasoning text. */
  reasoningWords: number;
  /** Distinct paths from read/list tools. */
  readPaths: string[];
  /** Distinct paths from write/patch tools. */
  writePaths: string[];
  searchCount: number;
  shellCount: number;
  mcpCount: number;
  otherToolCount: number;
  /** From run.changes summary when present; also counts in-flight write tools. */
  filesChangedCount: number;
  addedLines: number;
  removedLines: number;
  toolOk: number;
  toolFailed: number;
  directAnswer: boolean;
}

export function summarizeRunActivity(run: RunView): RunActivitySummary {
  const readSet = new Set<string>();
  const writeSet = new Set<string>();
  let reasoningWords = 0;
  let searchCount = 0;
  let shellCount = 0;
  let mcpCount = 0;
  let otherToolCount = 0;
  let toolOk = 0;
  let toolFailed = 0;

  for (const item of run.items) {
    if (item.kind === "reasoning") {
      reasoningWords += item.text.split(/\s+/).filter(Boolean).length;
      continue;
    }
    if (item.kind !== "tool") continue;
    if (item.state === "ok") toolOk += 1;
    if (item.state === "failed") toolFailed += 1;
    const cat = toolCategory(item.toolName);
    const path = toolTargetPath(item.toolName, item.argumentsJson);
    if (cat === "read" && path) readSet.add(path);
    if (cat === "write" && path) writeSet.add(path);
    if (cat === "search") searchCount += 1;
    if (cat === "shell") shellCount += 1;
    if (cat === "mcp") mcpCount += 1;
    if (cat === "other") otherToolCount += 1;
  }

  const changes = run.changes;
  const filesFromSummary = changes?.files.length ?? 0;
  const filesChangedCount = Math.max(filesFromSummary, writeSet.size);
  const addedLines =
    filesFromSummary > 0
      ? (changes?.files.reduce((n, f) => n + f.addedLines, 0) ?? 0)
      : 0;
  const removedLines =
    filesFromSummary > 0
      ? (changes?.files.reduce((n, f) => n + f.removedLines, 0) ?? 0)
      : 0;

  const hasTools =
    readSet.size > 0 ||
    writeSet.size > 0 ||
    searchCount > 0 ||
    shellCount > 0 ||
    mcpCount > 0 ||
    otherToolCount > 0 ||
    filesChangedCount > 0;
  const directAnswer = reasoningWords === 0 && !hasTools;

  return {
    reasoningWords,
    readPaths: [...readSet],
    writePaths: [...writeSet],
    searchCount,
    shellCount,
    mcpCount,
    otherToolCount,
    filesChangedCount,
    addedLines,
    removedLines,
    toolOk,
    toolFailed,
    directAnswer,
  };
}

/** Vertical timeline steps derived from `run.items` (newest last). */
export function buildTimelineSteps(run: RunView, t?: WebviewI18n["t"]): TimelineStep[] {
  const steps: TimelineStep[] = [];
  let lastAssistantIdx = -1;
  for (let i = 0; i < run.items.length; i++) {
    const item = run.items[i];
    if (item?.kind === "assistant" && item.text.trim() !== "") lastAssistantIdx = i;
  }

  for (let i = 0; i < run.items.length; i++) {
    const item = run.items[i]!;
    switch (item.kind) {
      case "reasoning": {
        const text = item.text.trim();
        const words = text.split(/\s+/).filter(Boolean).length;
        const live = i === run.items.length - 1 && run.status === "executing";
        steps.push({
          id: item.id,
          kind: "reasoning",
          label: "reasoning",
          detail: text ? truncateOneLine(text, 120) : words > 0 ? `${words}` : undefined,
          state: live ? "running" : "ok",
        });
        break;
      }
      case "tool": {
        const cat = toolCategory(item.toolName);
        const path = toolTargetPath(item.toolName, item.argumentsJson);
        const mcpDetail = cat === "mcp" ? truncateOneLine(summarizeArgs(item.toolName, item.argumentsJson), 48) : undefined;
        steps.push({
          id: item.id,
          kind: "tool",
          label: toolDisplayLabel(item.toolName, t),
          detail: path ?? mcpDetail,
          path,
          state: item.state,
          toolName: item.toolName,
          preview: item.approval?.preview,
          argumentsJson: item.argumentsJson,
          callId: item.callId,
        });
        if (cat === "write" && !path) {
          steps[steps.length - 1]!.detail = summarizeArgsInline(item.toolName, item.argumentsJson);
        }
        break;
      }
      case "plan":
        steps.push({ id: item.id, kind: "plan", label: "plan", state: item.decision === "pending" ? "pending" : "ok" });
        break;
      case "assistant":
        if (item.text.trim() !== "") {
          steps.push({
            id: item.id,
            kind: "assistant",
            label: "response",
            assistantPhase: i === lastAssistantIdx ? "final" : "interim",
          });
        }
        break;
      case "error":
        steps.push({ id: item.id, kind: "error", label: item.code, detail: item.message, state: "failed" });
        break;
      case "filesChanged":
        steps.push({ id: item.id, kind: "filesChanged", label: "files", detail: String(item.files.length), state: "ok" });
        break;
      case "contextCompacted":
        steps.push({
          id: item.id,
          kind: "contextCompacted",
          label: "contextCompacted",
          detail: `${item.beforeTokens}→${item.afterTokens}`,
          state: "ok",
          beforeTokens: item.beforeTokens,
          afterTokens: item.afterTokens,
          summarizedByModel: item.summarizedByModel,
        });
        break;
      default:
        break;
    }
  }
  return steps;
}

/** Compact strip: tools / plan / errors only — assistant prose stays in the body below. */
export function buildCompactTimelineSteps(run: RunView, t?: WebviewI18n["t"]): TimelineStep[] {
  return buildTimelineSteps(run, t).filter((s) => s.kind !== "assistant");
}

function truncateOneLine(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return one.slice(0, max - 1) + "…";
}

function summarizeArgsInline(toolName: string, argumentsJson: string): string | undefined {
  try {
    const v = JSON.parse(argumentsJson) as Record<string, unknown>;
    const p = v.path;
    return typeof p === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

export function extractDiffPreview(preview: string | undefined, output: string): string {
  const p = preview?.trim() ?? "";
  if (p !== "") return p;
  if (output.includes("@@") && (output.includes("--- ") || output.includes("+++ "))) return output;
  return "";
}

/** Live action for status bar / activity strip while a run is in progress. */
export interface RunLiveAction {
  phase:
    | "planning"
    | "thinking"
    | "reasoning"
    | "reading"
    | "writing"
    | "shell"
    | "search"
    | "tool"
    | "awaiting"
    | "waiting";
  labelKey: MessageKey;
  detail?: string;
  path?: string;
}

/** 「规划下一步…」慢响应档位（毫秒）；见 `live.waitingModel*` i18n。 */
export const PLANNING_SLOW_MS = 8_000;
export const PLANNING_LONG_MS = 30_000;

export function planningLiveLabelKey(elapsedMs: number): string {
  if (elapsedMs >= PLANNING_LONG_MS) return "live.waitingModelLong";
  if (elapsedMs >= PLANNING_SLOW_MS) return "live.waitingModelSlow";
  return "live.waitingModel";
}

/** Next harness：主文案固定 waitingModel，慢档只走 meta。 */
export function planningLiveCopyKeys(labelKey: string): { nameKey: string; metaKey: string | null } {
  if (labelKey === "live.waitingModelSlow") {
    return { nameKey: "live.waitingModel", metaKey: "live.waitingModelSlowMeta" };
  }
  if (labelKey === "live.waitingModelLong") {
    return { nameKey: "live.waitingModel", metaKey: "live.waitingModelLongMeta" };
  }
  return { nameKey: "live.waitingModel", metaKey: null };
}

/** Plan-mode phase cues derived from timeline items (ask / draft plan / todos). */
export interface PlanPhaseContext {
  hasPendingQuestions: boolean;
  hasResolvedQuestions: boolean;
  hasPlan: boolean;
  askQuestionsRunning: boolean;
  updateTodosRunning: boolean;
}

/** Timeline includes Plan-mode artifacts (questions / plan / ask_questions / update_todos). */
export function isPlanWorkflowTimeline(items: RunView["items"]): boolean {
  for (const item of items) {
    if (item.kind === "questions" || item.kind === "plan") return true;
    if (
      item.kind === "tool" &&
      (item.toolName === "builtin:ask_questions" || item.toolName === "builtin:update_todos")
    ) {
      return true;
    }
  }
  return false;
}

export function buildPlanPhaseContext(items: RunView["items"]): PlanPhaseContext {
  let hasPendingQuestions = false;
  let hasResolvedQuestions = false;
  let hasPlan = false;
  for (const item of items) {
    if (item.kind === "questions") {
      if (item.decision === "pending") hasPendingQuestions = true;
      else hasResolvedQuestions = true;
    }
    if (item.kind === "plan") hasPlan = true;
  }
  const askQuestionsRunning = items.some(
    (i) => i.kind === "tool" && i.toolName === "builtin:ask_questions" && i.state === "running",
  );
  const updateTodosRunning = items.some(
    (i) => i.kind === "tool" && i.toolName === "builtin:update_todos" && i.state === "running",
  );
  return {
    hasPendingQuestions,
    hasResolvedQuestions,
    hasPlan,
    askQuestionsRunning,
    updateTodosRunning,
  };
}

/** Process / prep rows that sit after a read but are not a new user-visible phase. */
function isExploreBurstNoise(kind: RunView["items"][number]["kind"]): boolean {
  return (
    kind === "toolResultPruned" ||
    kind === "contextBreakdown" ||
    kind === "queryRefined" ||
    kind === "intentRouted" ||
    kind === "contextCompacted" ||
    kind === "modelFallback" ||
    kind === "mcpConnectorExcluded" ||
    kind === "mediaRejected" ||
    kind === "event" ||
    kind === "approval" ||
    kind === "checkpointRestored" ||
    kind === "budgetLimit" ||
    kind === "todoStarted" ||
    kind === "filesChanged"
  );
}

function isExploreToolCategory(cat: ReturnType<typeof toolCategory>): boolean {
  return cat === "read" || cat === "search" || cat === "mcp";
}

/**
 * Timeline tail is still a read/search burst (model may dispatch more explore tools).
 * Used to suppress misleading「规划下一步」while the explore accordion stays live.
 *
 * `reasoning` 不算噪声也不延续突发：模型开始流式思考就说明上一批探索已经结束，
 * 否则 Think 行已经亮起时，上面的 Explore 组头还在转圈（两个 live 同时出现）。
 */
export function isExploreBurstActive(
  items: RunView["items"],
  live: boolean,
  terminal: boolean,
): boolean {
  if (!live || terminal) return false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (isExploreBurstNoise(item.kind)) continue;
    if (item.kind === "assistant") {
      return item.text.trim().length === 0;
    }
    if (item.kind === "tool") {
      return isExploreToolCategory(toolCategory(item.toolName));
    }
    return false;
  }
  return false;
}

/** One rendered activity-stream piece: a delegate section or a single timeline block. */
export type StreamTailPiece = { kind: "delegate" } | { kind: "block"; block: StreamBlock };

/**
 * Key of the explore group that carries the run's live tail, or `null` when anything else is
 * rendered last — a Think row, the TodoPanel, a shell row, a pending question.
 *
 * `block.live` only covers「组里还有 running 工具」. While the model composes the next call
 * between two read batches no line inside the group is running, so the group head still needs
 * this second signal to show探索中. The signal must be anchored to the **end of the whole feed**:
 * judging by「本段最后一个 explore 组」keeps a group live long after it finished, and the Think row
 * plus TodoPanel below it are already the ones holding the user's attention.
 */
export function trailingExploreGroupKey(
  pieces: readonly StreamTailPiece[],
  live: boolean,
  terminal: boolean,
): string | null {
  if (!live || terminal) return null;
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i]!;
    if (piece.kind === "delegate") return null;
    return piece.block.kind === "file-explore" ? piece.block.key : null;
  }
  return null;
}

/**
 * Live chrome for one explore group head: only the feed's trailing group while the run is still
 * bursting read/search tools. Both halves are needed — the burst says「模型还在探索」，the tail
 * key 说「探索就发生在这个组里」。
 */
export function isExploreGroupPhaseLive(
  exploreBurstActive: boolean,
  tailExploreKey: string | null,
  groupKey: string,
): boolean {
  return exploreBurstActive && tailExploreKey !== null && groupKey === tailExploreKey;
}

/** Prefer phase-specific labels while the model is between plan-mode milestones. */
export function derivePlanModePhaseLabelKey(ctx: PlanPhaseContext): string | null {
  if (ctx.askQuestionsRunning || ctx.hasPendingQuestions) {
    return "stream.planPhase.clarifying";
  }
  if (ctx.updateTodosRunning) {
    return "stream.planPhase.creatingTodos";
  }
  if (ctx.hasResolvedQuestions && !ctx.hasPlan) {
    return "stream.planPhase.drafting";
  }
  return null;
}

/**
 * Hide Plan-phase harness rows while the model is still streaming thought or answer text.
 * Avoids「正在创建计划…」alongside a live Think row.
 */
export function isPlanPhaseCueSuppressed(
  items: RunView["items"],
  terminal: boolean,
  liveAction: RunLiveAction | null,
): boolean {
  if (terminal) return true;
  if (liveAction?.phase === "reasoning") return true;
  const last = items[items.length - 1];
  if (!last) return false;
  if (last.kind === "reasoning") return true;
  if (last.kind === "assistant" && last.text.trim().length > 0) return true;
  return false;
}

/** Live action from timeline items (stream feed). */
export function deriveLiveRunActionFromItems(items: RunView["items"], terminal: boolean, t?: WebviewI18n["t"]): RunLiveAction | null {
  if (terminal) return null;

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "tool") {
      if (item.state === "awaiting" || item.approval) {
        return {
          phase: "awaiting",
          labelKey: "runbar.awaitingTool",
          detail: toolDisplayLabel(item.toolName, t),
        };
      }
      if (item.state === "running") {
        const cat = toolCategory(item.toolName);
        const path = toolTargetPath(item.toolName, item.argumentsJson);
        const detail = path ? pathBasename(path) : summarizeArgs(item.toolName, item.argumentsJson);
        if (cat === "write") {
          return { phase: "writing", labelKey: "stream.editing", path, detail };
        }
        if (cat === "read") {
          return { phase: "reading", labelKey: "stream.reading", path, detail };
        }
        if (cat === "shell") {
          return { phase: "shell", labelKey: "stream.runShell", detail };
        }
        if (cat === "search") {
          return { phase: "search", labelKey: "stream.searching", detail };
        }
        return { phase: "tool", labelKey: "activity.working", detail: toolDisplayLabel(item.toolName, t) };
      }
    }
    if (item.kind === "reasoning" && i === items.length - 1) {
      return { phase: "reasoning", labelKey: "reasoning.live" };
    }
  }

  if (items.length === 0) {
    return { phase: "planning", labelKey: "live.waitingModel" };
  }

  const last = items[items.length - 1]!;
  // 模型已输出 assistant 正文且没有在跑的工具：多半在等 daemon 收尾（metrics / completed），
  // 不应再显示「规划下一步」（纯 Q&A 会误卡在此）。
  if (last.kind === "assistant" && last.text.trim().length > 0) {
    return null;
  }

  // 工具已结束、尾部非 reasoning：等下一轮模型（Planning next step）。
  // 探索突发未结束时不报 planning，避免「规划下一步」在两次读取之间闪烁。
  if (isExploreBurstActive(items, true, terminal)) {
    return null;
  }
  const hasActivity = items.some(
    (i) => i.kind === "tool" || i.kind === "assistant" || i.kind === "reasoning",
  );
  if (hasActivity) {
    return { phase: "planning", labelKey: "live.waitingModel" };
  }
  // Routing / context events only — model has not started. "下一步" implies a prior step.
  return { phase: "planning", labelKey: "live.waitingModel" };
}

export function deriveLiveRunAction(run: RunView, t?: WebviewI18n["t"]): RunLiveAction | null {
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  return deriveLiveRunActionFromItems(run.items, terminal, t);
}

function pathBasename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function planSubheadingTitle(line: string): string | null {
  const m = line.match(/^#{2,6}\s+(?!Plan\b)(.+)/i);
  if (!m?.[1]) return null;
  const text = stripInlineMarkdown(m[1].trim());
  return text.length > 0 ? text : null;
}

/** Section titles that are not the plan document title (build / todo panel). */
function isPlanMetaHeading(text: string): boolean {
  const t = text.trim().toLowerCase();
  return /^(结论|概要|摘要|总结|背景|说明|summary|conclusion|overview|abstract|tl;dr)$/.test(t);
}

/** First markdown heading in a plan doc, for Build / todo panel titles. */
export function parsePlanTitle(markdown: string): string | null {
  for (const line of markdown.split("\n")) {
    const m = line.match(/^#\s+(?!Plan\b)(.+)/i);
    if (m?.[1]) {
      const text = stripInlineMarkdown(m[1].trim());
      if (text && !isPlanMetaHeading(text)) return text;
    }
  }
  let seenPlan = false;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (/^##\s+Plan\b/i.test(line)) {
      seenPlan = true;
      continue;
    }
    if (!seenPlan) continue;
    if (!line) continue;
    const subheading = planSubheadingTitle(line);
    if (subheading && !isPlanMetaHeading(subheading)) {
      return subheading.length > 80 ? truncatePlanStepPreview(subheading, 80) : subheading;
    }
    if (isPlanListLine(line)) continue;
    const text = stripInlineMarkdown(line);
    if (text.length > 0) {
      return text.length > 80 ? truncatePlanStepPreview(text, 80) : text;
    }
  }
  const steps = parsePlanSteps(markdown);
  return steps[0] ? truncatePlanStepPreview(steps[0], 80) : null;
}

function isPlanCheckboxLine(line: string): boolean {
  return /^\s*[-*]\s+\[[ xX]\]/.test(line);
}

function isPlanListLine(line: string): boolean {
  return (
    isPlanCheckboxLine(line) ||
    /^\s*\d+[.)]\s+/.test(line) ||
    /^[一二三四五六七八九十]+[、.]/.test(line.trim())
  );
}

function planBlurbFromSteps(steps: string[], title: string | null, maxLen: number): string {
  let start = 0;
  if (title && steps[0]) {
    const first = truncatePlanStepPreview(steps[0], 80);
    if (first === title || steps[0] === title) start = 1;
  }
  const rest = steps.slice(start, start + 3);
  if (rest.length === 0) return "";
  return truncatePlanStepPreview(rest.join(" · "), maxLen);
}

/** One–two line summary for the chat Plan card; stops before detailed `###` sections or todos. */
export function parsePlanBlurb(markdown: string, maxLen = 160): string {
  const steps = parsePlanSteps(markdown);
  const title = parsePlanTitle(markdown);
  let seenPlan = false;
  let inSummary = false;
  const summary: string[] = [];

  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (/^##\s+Plan\b/i.test(line)) {
      seenPlan = true;
      continue;
    }
    if (!seenPlan) continue;
    if (!line) continue;

    if (/^#\s+(?!Plan\b)/i.test(line)) {
      inSummary = true;
      continue;
    }
    if (!inSummary) {
      if (planSubheadingTitle(line) || isPlanCheckboxLine(line)) break;
      if (isPlanListLine(line)) continue;
      const text = stripInlineMarkdown(line);
      if (!text || text === title) continue;
      inSummary = true;
      summary.push(text);
      continue;
    }

    if (planSubheadingTitle(line) || isPlanCheckboxLine(line)) break;
    if (isPlanListLine(line)) break;
    const text = stripInlineMarkdown(line);
    if (!text || text === title) continue;
    summary.push(text);
    if (summary.join(" ").replace(/\s+/g, " ").trim().length >= maxLen) break;
  }

  const joined = summary.join(" ").replace(/\s+/g, " ").trim();
  if (joined) return truncatePlanStepPreview(joined, maxLen);
  return planBlurbFromSteps(steps, title, maxLen);
}

/** Plan card detail while streaming or when `parsePlanBlurb` is still empty. */
export function parsePlanHarnessBlurb(markdown: string, maxLen = 160): string {
  const blurb = parsePlanBlurb(markdown, maxLen);
  if (blurb.trim()) return blurb;
  const steps = parsePlanSteps(markdown);
  if (steps.length > 0) {
    return truncatePlanStepPreview(steps.slice(0, 6).map((s) => `· ${s}`).join("\n"), maxLen);
  }
  const buf: string[] = [];
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#+\s/.test(line)) {
      const heading = stripInlineMarkdown(line.replace(/^#+\s+/, ""));
      if (isPlanMetaHeading(heading)) continue;
      continue;
    }
    const text = stripInlineMarkdown(line);
    if (text) buf.push(text);
    if (buf.join(" ").replace(/\s+/g, " ").trim().length >= maxLen) break;
  }
  return truncatePlanStepPreview(buf.join(" "), maxLen);
}

/** Full plan body for the panel (title, detail sections, prose); checkbox todos render separately. */
export function parsePlanDetailMarkdown(markdown: string): string {
  const lines = stripConfirmationTail(markdown.split("\n"));
  const out: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push(raw);
      continue;
    }
    if (isPlanCheckboxLine(trimmed)) continue;
    out.push(raw);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripConfirmationTail(lines: string[]): string[] {
  const idx = lines.findIndex((line) =>
    /需要你确认|请确认后再|请回复确认|needs your confirmation|before proceeding/i.test(line.trim()),
  );
  return idx >= 0 ? lines.slice(0, idx) : lines;
}

/** Lines under `## Plan` until the next `##` heading (fallback: whole doc). */
function planSectionLines(markdown: string): string[] {
  const lines = markdown.split("\n");
  let inPlan = false;
  const section: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (/^##\s+Plan\b/i.test(line)) {
      inPlan = true;
      continue;
    }
    if (inPlan && /^##\s+/.test(line)) break;
    if (inPlan) section.push(raw);
  }
  return stripConfirmationTail(section.length > 0 ? section : lines);
}

function collectCheckboxSteps(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*[-*]\s+\[[ xX]\]\s+(.+)/);
    if (m?.[1]) out.push(stripInlineMarkdown(m[1].trim()));
  }
  return out;
}

function collectNumberedSteps(lines: string[], min: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*\d+[.)]\s+(.+)/);
    if (m?.[1]) out.push(stripInlineMarkdown(m[1].trim()));
  }
  return out.length >= min ? out : [];
}

function collectChineseSteps(lines: string[], min: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*([一二三四五六七八九十]+)[、.)]\s*(.+)/);
    if (m?.[2]) out.push(stripInlineMarkdown(m[2].trim()));
  }
  return out.length >= min ? out : [];
}

function collectHeadingSteps(lines: string[], level: 2 | 3, min: number): string[] {
  const re = level === 2 ? /^##\s+(?!#)(.+)/ : /^###\s+(?!#)(.+)/;
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(re);
    if (!m?.[1]) continue;
    const text = stripInlineMarkdown(m[1].trim());
    if (/^plan$/i.test(text)) continue;
    out.push(text);
  }
  return out.length >= min ? out : [];
}

/**
 * 用编辑后的步骤替换计划 md 里的 checkbox 块（连续 `- [ ]/- [x]` 行，中间允许空行）。
 * 没有 checkbox 块就在文末补一段；`- [x]` 的勾选状态不保留 —— 编辑即重排，勾选状态由
 * Build 后的 `update_todos` 事件接管，编辑态的勾选没有意义。
 */
export function replacePlanCheckboxSteps(markdown: string, steps: string[]): string {
  const lines = markdown.split("\n");
  const isCheckbox = (line: string) => /^\s*- \[( |x|X)\]/.test(line);
  const start = lines.findIndex(isCheckbox);
  const replacement = steps
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => `- [ ] ${s}`);
  if (start === -1) {
    if (replacement.length === 0) return markdown;
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1]!.trim() === "") trimmed.pop();
    return [...trimmed, "", ...replacement].join("\n");
  }
  let end = start;
  for (let i = start + 1; i < lines.length; i++) {
    if (isCheckbox(lines[i]!)) end = i;
    else if (lines[i]!.trim() === "") continue;
    else break;
  }
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end + 1)].join("\n");
}

/** Parse plan markdown into checklist steps for the plan card (avoid duplicating full prose). */
export function parsePlanSteps(markdown: string): string[] {
  const planLines = planSectionLines(markdown);
  const allLines = markdown.split("\n");

  const checkbox = collectCheckboxSteps(planLines);
  if (checkbox.length > 0) return checkbox.slice(0, 24);

  const planNumbered = collectNumberedSteps(planLines, 1);
  if (planNumbered.length > 0) return planNumbered.slice(0, 24);

  const allNumbered = collectNumberedSteps(allLines, 2);
  if (allNumbered.length > 0) return allNumbered.slice(0, 24);

  const chinese = collectChineseSteps(planLines, 2);
  if (chinese.length > 0) return chinese.slice(0, 24);

  const h3 = collectHeadingSteps(planLines, 3, 2);
  if (h3.length > 0) return h3.slice(0, 16);

  const h2 = collectHeadingSteps(allLines, 2, 2);
  if (h2.length > 0) return h2.slice(0, 16);

  return [];
}

/** One-line preview for plan step rows in the chat card. */
export function truncatePlanStepPreview(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function seedTodosFromPlan(planItem: PlanItem, liveTodos: TodoEntry[]): TodoEntry[] {
  if (liveTodos.length > 0) return liveTodos;
  return parsePlanSteps(planItem.planMarkdown).map((content, i) => ({
    id: `plan-${i}`,
    content,
    status: "pending" as const,
  }));
}

function liveTodosForPlanBuild(planRun: RunView, continuation: RunView | null): TodoEntry[] {
  return pickBestTodoSnapshot([
    planRun.todos,
    continuation?.todos,
    latestUpdateTodosFromItems(planRun.items),
    continuation ? latestUpdateTodosFromItems(continuation.items) : undefined,
  ]);
}

/** After approve: todos on continuation run (Agent→Plan) or same run (Composer Plan); seed from plan steps until `update_todos`. */
export function resolvePlanBuildState(
  planRun: RunView,
  allRuns: RunView[],
): { todos: TodoEntry[]; terminal: boolean; title: string } | null {
  const planItem = planRun.items.find((i): i is PlanItem => i.kind === "plan");
  if (!planItem) return null;
  if (planItem.decision !== "approved" && planItem.decision !== "edited") return null;

  const title = parsePlanTitle(planItem.planMarkdown) ?? "Plan";

  if (!planApprovesWithExecution(planRun, allRuns)) {
    // Composer Plan: same run continues after approve; mode becomes "auto" once resolved.
    if (planRun.parentRunId != null) return null;
    const todos = seedTodosFromPlan(planItem, liveTodosForPlanBuild(planRun, null));
    if (todos.length === 0) return null;
    return { todos, terminal: isTerminalStatus(planRun.status), title };
  }

  const continuation =
    (planItem.continuationRunId
      ? allRuns.find((r) => r.runId === planItem.continuationRunId)
      : null) ??
    allRuns.find((r) => r.parentRunId === planRun.runId) ??
    null;

  const todos = seedTodosFromPlan(planItem, liveTodosForPlanBuild(planRun, continuation ?? null));
  if (todos.length === 0) return null;

  const terminal = continuation
    ? isTerminalStatus(continuation.status)
    : isTerminalStatus(planRun.status);

  return { todos, terminal, title };
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

