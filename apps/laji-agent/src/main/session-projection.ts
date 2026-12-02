/**
 * Stateless helpers shared by the timeline modules: sequence-gap detection and IPC payload
 * shaping. Session state itself lives in `timeline/session-registry.ts`; nothing here merges or
 * ranks two versions of a conversation — the daemon event log is the only authority for content.
 */

import { isTerminalStatus } from "@laji/client-core/shared/events";
import {
  IPC_RUN_ITEMS_PAGE_SIZE,
  IPC_SNAPSHOT_MAX_ITEMS_PER_RUN,
} from "@laji/client-core/shared/messages";
import type { ConversationState, RunItem, RunView } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

/** Orphan event buffer per run before forcing full replay from daemon. */
export const ORPHAN_EVENTS_PER_RUN = 1024;

/** IPC snapshot payload warn threshold (bytes, JSON serialized). */
export const IPC_SNAPSHOT_WARN_BYTES = 4 * 1024 * 1024;

/**
 * Byte budget for one snapshot frame, deliberately under the warn threshold.
 *
 * The item cap alone does not bound a frame: 200 rows of tool output or reasoning per turn is
 * routinely several MB, and nothing stops a session from summing that over every turn it ships.
 * What is left over after this budget is handed back as unread history — rows cleared, `lastSeq`
 * zeroed, the same representation the disk-cache budget uses — so lazy history refills those turns
 * when the reader scrolls back to them. That only works while the renderer is willing to pull a
 * deferred turn (`conversationLazyHistory`), which is why the controller skips the budget when the
 * setting is off; see `TimelineControllerDeps.lazyHistory`.
 */
export const IPC_SNAPSHOT_MAX_BYTES = 3 * 1024 * 1024;

/**
 * First-paint **row** budget for one frame.
 *
 * 字节预算管不住首屏成本：行短但轮数多时（20 轮 × 200 行 = 4000 行）字节远没到 3MB，而
 * renderer 收到一帧后要处理/布局的就是**行数**（实测进入会话耗时随轮数线性增长：4 轮 379ms、
 * 20 轮 914ms，其中一次 649ms 的主线程冻结）。所以首屏再压一道总行数闸：从最新轮往旧累计，
 * 超出就整轮清空交给懒加载（与字节预算同一条回归路径，`droppedRunIds` 会登记它们）。
 */
export const IPC_SNAPSHOT_MAX_TOTAL_ITEMS = 1_200;

export function detectSeqGap(lastSeq: number, evSeq: number): boolean {
  return evSeq !== 0 && evSeq > lastSeq + 1;
}

export function runLastSeq(conversation: ConversationState, runId: string): number {
  return normalizeConversationState(conversation).runs.find((r) => r.runId === runId)?.lastSeq ?? 0;
}

/**
 * Serialized form of a frame's conversation, so the byte budget and the duplicate-frame guard in
 * `postFrame` share one `JSON.stringify` (a multi-MB one is not free to redo).
 */
export function snapshotPayloadJson(conversation: ConversationState): string | null {
  try {
    return JSON.stringify(conversation);
  } catch {
    return null;
  }
}

export function snapshotPayloadBytes(conversation: ConversationState): number {
  const json = snapshotPayloadJson(conversation);
  return json === null ? 0 : Buffer.byteLength(json, "utf8");
}

export function trimRunItemsForIpc(run: RunView, maxItems: number): RunView {
  if (run.items.length <= maxItems) return run;
  const head = Math.floor(maxItems / 2);
  const tail = maxItems - head;
  return {
    ...run,
    items: [...run.items.slice(0, head), ...run.items.slice(-tail)],
  };
}

export { IPC_RUN_ITEMS_PAGE_SIZE, IPC_SNAPSHOT_MAX_ITEMS_PER_RUN };

export interface TimelineRunPagePayload {
  runId: string;
  pageIndex: number;
  totalPages: number;
  items: RunItem[];
  /** True when pages omit a middle segment (head/tail snapshot already sent). */
  omittedMiddle: boolean;
}

export interface SnapshotBuild {
  conversation: ConversationState;
  pages: TimelineRunPagePayload[];
  /**
   * Turns whose rows the byte budget cleared, oldest first (chain order).
   *
   * Clearing rows makes a turn read as "never loaded" to the renderer, and the renderer only asks
   * for such a turn when the host lists it as deferred — so the caller must re-register these ids,
   * or the turn silently stays empty.
   */
  droppedRunIds: string[];
}

/**
 * Fit one frame into `maxBytes` by keeping whole turns from the newest end.
 *
 * A cleared turn is the shape the cache budget already produces (`items: []`, `lastSeq: 0`): history
 * nobody has read yet, refilled on demand. Three rails keep that from destroying something the user
 * is looking at:
 *
 *   * a turn still running is never cleared — a blanked live row is worse than a large frame;
 *   * the newest turn that has rows always stays, so a single oversized turn still ships whole and
 *     the warn log stays the honest signal for it;
 *   * **the newest *finished* turn that has rows always stays too.** Without this one a long running
 *     turn — which the first rail keeps unconditionally, and which can be several MB on its own —
 *     eats the whole budget, and every finished turn above it is evicted. The reader then opens a
 *     running session onto its live thinking/explore stream sitting over an empty column, with no
 *     history to scroll from; the moment the turn finishes it becomes the newest turn with rows and
 *     is kept, which is why reopening *after* it ends looks fine. Counting the live turn against the
 *     budget while protecting the turn beneath it keeps one finished turn on screen at all times.
 */
function fitRunsToByteBudget(
  runs: readonly RunView[],
  maxBytes: number,
  maxItems: number = IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
): { runs: RunView[]; droppedRunIds: string[] } {
  const next = runs.map((run) => ({ ...run }));
  const dropped: string[] = [];
  let bytes = 0;
  let items = 0;
  let keptNewest = false;
  let keptNewestFinished = false;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const run = next[i]!;
    if (run.items.length === 0) continue;
    const size = Buffer.byteLength(JSON.stringify(run), "utf8");
    const terminal = isTerminalStatus(run.status);
    // Rails — see the doc comment. Only a terminal turn is ever evictable, and the newest one is
    // exempt so the live stream always has at least one finished turn above it.
    const protectedTurn = !keptNewest || (terminal && !keptNewestFinished);
    const overBytes = bytes + size > maxBytes;
    const overItems = items + run.items.length > maxItems;
    if (!protectedTurn && terminal && (overBytes || overItems)) {
      next[i] = { ...run, items: [], lastSeq: 0 };
      dropped.push(run.runId);
      continue;
    }
    bytes += size;
    items += run.items.length;
    keptNewest = true;
    if (terminal) keptNewestFinished = true;
  }
  // Collected newest-first while walking back; callers index it against a chain-order conversation.
  return { runs: next, droppedRunIds: dropped.reverse() };
}

export function buildSnapshotWithPages(
  conversation: ConversationState,
  maxItemsPerRun: number,
  pageSize: number = IPC_RUN_ITEMS_PAGE_SIZE,
  maxBytes: number = IPC_SNAPSHOT_MAX_BYTES,
  maxTotalItems: number = IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
): SnapshotBuild {
  const normalized = normalizeConversationState(conversation);
  const pages: TimelineRunPagePayload[] = [];
  const runs = normalized.runs.map((run) => {
    if (run.items.length <= maxItemsPerRun) return run;
    const head = Math.floor(maxItemsPerRun / 2);
    const tail = maxItemsPerRun - head;
    const middle = run.items.slice(head, run.items.length - tail);
    const totalPages = Math.ceil(middle.length / pageSize);
    for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
      const start = pageIndex * pageSize;
      pages.push({
        runId: run.runId,
        pageIndex,
        totalPages,
        items: middle.slice(start, start + pageSize),
        omittedMiddle: true,
      });
    }
    return trimRunItemsForIpc(run, maxItemsPerRun);
  });
  const fitted = fitRunsToByteBudget(runs, maxBytes, maxTotalItems);
  const dropped = new Set(fitted.droppedRunIds);
  return {
    conversation: { runs: fitted.runs },
    // A page for a cleared turn would arrive for a turn the pane believes is unread, and the pane
    // would have no snapshot basis to apply it to; lazy history refills that turn wholesale instead.
    pages: pages.filter((page) => !dropped.has(page.runId)),
    droppedRunIds: fitted.droppedRunIds,
  };
}
