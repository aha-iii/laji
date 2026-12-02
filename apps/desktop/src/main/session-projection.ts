/**
 * Stateless helpers shared by the timeline modules: sequence-gap detection and IPC payload
 * shaping. Session state itself lives in `timeline/session-registry.ts`; nothing here merges or
 * ranks two versions of a conversation — the daemon event log is the only authority for content.
 */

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

export function detectSeqGap(lastSeq: number, evSeq: number): boolean {
  return evSeq !== 0 && evSeq > lastSeq + 1;
}

export function runLastSeq(conversation: ConversationState, runId: string): number {
  return normalizeConversationState(conversation).runs.find((r) => r.runId === runId)?.lastSeq ?? 0;
}

export function snapshotPayloadBytes(conversation: ConversationState): number {
  try {
    return Buffer.byteLength(JSON.stringify(conversation), "utf8");
  } catch {
    return 0;
  }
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

export function buildSnapshotWithPages(
  conversation: ConversationState,
  maxItemsPerRun: number,
  pageSize: number = IPC_RUN_ITEMS_PAGE_SIZE,
): { conversation: ConversationState; pages: TimelineRunPagePayload[] } {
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
  return { conversation: { runs }, pages };
}
