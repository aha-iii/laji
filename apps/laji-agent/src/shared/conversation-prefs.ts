export type ComposerBusyPolicy = "queue" | "parallel";
export type ComposerQueuedSendPolicy = "interrupt" | "wait";
/**
 * 排队项归属（见 docs/design/parallel-queue-client-side.md）：
 * `client-queue` = 排队期不落 run（消息留在本地队列，放行时才 CreateRun）；
 * `daemon-held` = 旧语义（`createRun(start_held=true)` 挂一条 `status=created` 的真 run）。
 */
export type ParallelQueueMode = "client-queue" | "daemon-held";
export type { ConversationUsageSummary, ConversationRenderMode } from "@laji/client-core/shared/conversation-prefs";
export {
  normalizeConversationUsageSummary,
  normalizeConversationRenderMode,
  shouldShowInChatUsageSummary,
} from "@laji/client-core/shared/conversation-prefs";

const BUSY = new Set<ComposerBusyPolicy>(["queue", "parallel"]);
const QUEUED = new Set<ComposerQueuedSendPolicy>(["interrupt", "wait"]);
const PARALLEL_QUEUE = new Set<ParallelQueueMode>(["client-queue", "daemon-held"]);

export function normalizeComposerBusyPolicy(raw: unknown, fallback: ComposerBusyPolicy): ComposerBusyPolicy {
  return typeof raw === "string" && BUSY.has(raw as ComposerBusyPolicy) ? (raw as ComposerBusyPolicy) : fallback;
}

export function normalizeComposerQueuedSendPolicy(raw: unknown, fallback: ComposerQueuedSendPolicy): ComposerQueuedSendPolicy {
  return typeof raw === "string" && QUEUED.has(raw as ComposerQueuedSendPolicy) ? (raw as ComposerQueuedSendPolicy) : fallback;
}

export function normalizeParallelQueueMode(raw: unknown, fallback: ParallelQueueMode): ParallelQueueMode {
  return typeof raw === "string" && PARALLEL_QUEUE.has(raw as ParallelQueueMode) ? (raw as ParallelQueueMode) : fallback;
}

/** Local calendar month `[startMs, endMs]` for usage aggregation. */
export function currentCalendarMonthRangeMs(nowMs = Date.now()): { sinceMs: number; untilMs: number } {
  const now = new Date(nowMs);
  const sinceMs = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
  const untilMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
  return { sinceMs, untilMs };
}
