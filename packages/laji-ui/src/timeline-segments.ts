import type { RunStatus, TodoEntry } from "@laji/client-core/shared/events";
import type { AssistantItem, RunItem, UiMode } from "@laji/client-core/shared/model";

/** Hide only the assistant that is the Plan card body — mid-turn Thinks stay in the stream. */
export function assistantIdsSuppressedForPlanWorkflow(
  items: RunItem[],
  _mode?: UiMode | null,
): ReadonlySet<string> {
  return assistantIdsSuppressedBeforePlan(items);
}

export type TimelineSegment =
  | { kind: "stream"; items: RunItem[] }
  | { kind: "answer"; item: AssistantItem };

/**
 * Drop only the final answer bubble. Keep event order so Think still splits
 * Explore bursts — a wall-clock sort was collapsing every read/search into one
 * group once the run finished.
 */
function streamItemsBeforeAnswer(items: RunItem[], finalAssistantId: string): RunItem[] {
  return items.filter((item) => !(item.kind === "assistant" && item.id === finalAssistantId));
}

/**
 * Run 未结束前：Auto/Plan 模式的说明性 prose（工具之间的「接下来我会…」）只进时间线
 * Think/interim，不进底部答案气泡——否则会先以正文样式裸输出，等下一工具开始再被
 * 收进 Think，看起来像「处理延迟」。
 * Ask 模式例外：用户在提问，assistant 正文就是答案本身，流式进答案气泡
 * （tests/timeline-segments.test.ts:80、:91 的规格）。
 * Run 结束后：assistant 最终答复才进 AnswerCard。
 */
export function shouldKeepAssistantInActivityStream(
  _items: RunItem[],
  terminal: boolean,
  mode: UiMode | null | undefined,
  status?: RunStatus | null,
): boolean {
  if (status === "cancelled") return mode !== "ask";
  if (terminal) return false;
  return mode !== "ask";
}

/**
 * Gateway/proxy filler when the model returned empty content (must not reach the answer bubble).
 * Example: `[System: Empty message content sanitised to satisfy protocol]`
 */
export function isProtocolPlaceholderAssistantText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return /^\[System:\s*Empty message content saniti[sz]ed to satisfy protocol\]$/i.test(t);
}

/** Run still has executable todo work (pending or in progress). */
export function runHasOpenTodos(todos: readonly TodoEntry[]): boolean {
  return todos.some((t) => t.status === "pending" || t.status === "in_progress");
}

/** Awaiting user input on a Questions card — prose stays in Think until resolved. */
export function runHasPendingQuestions(items: RunItem[]): boolean {
  return items.some((i) => i.kind === "questions" && i.decision === "pending");
}

/**
 * User-visible assistant prose in the answer bubble (stream or final).
 * REASONING deltas stay in the Think harness; assistant channel text must not reuse that chrome.
 */
export function shouldShowFinalAnswer(
  items: RunItem[],
  finalAssistantId: string | null,
  terminal: boolean,
  mode: UiMode | null | undefined = null,
  todos: readonly TodoEntry[] = [],
  status?: RunStatus | null,
): boolean {
  if (!finalAssistantId) return false;
  const idx = items.findIndex((i) => i.kind === "assistant" && i.id === finalAssistantId);
  if (idx < 0) return false;
  const answer = items[idx] as AssistantItem;
  if (isProtocolPlaceholderAssistantText(answer.text)) return false;
  // A completed run's final prose IS the answer. Stale pending-questions /
  // open-todos state (answered questions keep decision "pending" in history;
  // mid-run plan rejections leave todos open) must not bury the conclusion in
  // the Note stream — that reads as "everything is a Note, where is the answer".
  if (terminal && status === "completed") return true;
  if (runHasPendingQuestions(items)) return false;
  if (status === "cancelled" && mode !== "ask") return false;
  if (terminal && mode !== "ask" && runHasOpenTodos(todos)) return false;
  if (terminal) return true;

  if (shouldKeepAssistantInActivityStream(items, terminal, mode, status)) return false;

  const last = items[items.length - 1];
  if (last?.kind !== "assistant" || last.id !== finalAssistantId) return false;

  for (let i = idx + 1; i < items.length; i++) {
    const tail = items[i]!;
    if (tail.kind === "reasoning") return false;
    if (tail.kind === "tool" && tail.state === "running") return false;
  }
  return true;
}

function isAnswerAssistant(
  item: RunItem,
  finalAssistantId: string | null,
  showFinalAnswer: boolean,
  extraAnswerIds: ReadonlySet<string>,
): item is AssistantItem {
  return (
    item.kind === "assistant" &&
    ((showFinalAnswer && item.id === finalAssistantId) || extraAnswerIds.has(item.id))
  );
}

/**
 * Assistant prose immediately before a plan card belongs in the Plan harness blurb,
 * not a separate answer bubble or interim stream block (see harness-plan-icon-color prototype).
 */
export function assistantIdsSuppressedBeforePlan(items: RunItem[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.kind !== "plan") continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = items[j]!;
      if (prev.kind === "assistant") {
        ids.add(prev.id);
        break;
      }
      if (prev.kind !== "reasoning") break;
    }
  }
  return ids;
}

/** @deprecated Use `assistantIdsSuppressedBeforePlan` — preface is no longer promoted to the answer bubble. */
export function planPrefaceAnswerId(items: RunItem[]): string | null {
  return null;
}

/** Interleave stream steps and the final answer in daemon event order. */
export function buildTimelineSegments(
  items: RunItem[],
  finalAssistantId: string | null,
  showFinalAnswer: boolean,
  extraAnswerIds: readonly string[] = [],
): TimelineSegment[] {
  const answerIds = new Set(extraAnswerIds);
  if (showFinalAnswer && finalAssistantId) answerIds.add(finalAssistantId);

  // 最终答案单独成气泡；stream 保持事件顺序，避免把多轮 Explore 并成一组。
  if (showFinalAnswer && finalAssistantId && extraAnswerIds.length === 0) {
    const answerItem = items.find(
      (i): i is AssistantItem => i.kind === "assistant" && i.id === finalAssistantId,
    );
    if (answerItem) {
      return [
        { kind: "stream", items: streamItemsBeforeAnswer(items, finalAssistantId) },
        { kind: "answer", item: answerItem },
      ];
    }
  }

  if (answerIds.size > 0) {
    const segments: TimelineSegment[] = [];
    let buf: RunItem[] = [];
    const flush = () => {
      if (buf.length === 0) return;
      segments.push({ kind: "stream", items: buf });
      buf = [];
    };
    for (const item of items) {
      if (isAnswerAssistant(item, finalAssistantId, showFinalAnswer, answerIds)) {
        flush();
        segments.push({ kind: "answer", item });
        continue;
      }
      buf.push(item);
    }
    flush();
    const merged: TimelineSegment[] = [];
    for (const seg of segments) {
      const prev = merged[merged.length - 1];
      if (seg.kind === "stream" && prev?.kind === "stream") prev.items.push(...seg.items);
      else merged.push(seg);
    }
    return merged;
  }

  const segments: TimelineSegment[] = [];
  let buf: RunItem[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    segments.push({ kind: "stream", items: buf });
    buf = [];
  };

  for (const item of items) {
    if (item.kind === "assistant" && item.id === finalAssistantId) {
      if (showFinalAnswer) {
        flush();
        segments.push({ kind: "answer", item });
      } else {
        buf.push(item);
      }
      continue;
    }
    buf.push(item);
  }
  flush();

  const merged: TimelineSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (seg.kind === "stream" && prev?.kind === "stream") {
      prev.items.push(...seg.items);
    } else {
      merged.push(seg);
    }
  }
  return merged;
}
