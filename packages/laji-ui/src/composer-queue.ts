// Follow-up queue rules for the composer.
//
// One composer instance serves every session. The queue lives outside React so
// sidebar switches (which unmount ChatView while a session loads) do not drop
// entries the user typed but has not sent yet.

import { useCallback, useEffect, useMemo, useState } from "react";

import { isImagePath } from "@laji/client-core/shared/prompt";
import type { SendOptions } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";

/** Minimum shape the queue rules need; the composer adds the payload fields. */
export interface SessionQueued {
  id: number;
  /** Session the text was written in. */
  sessionId: string;
}

export interface QueuedComposerPayload extends SessionQueued {
  prompt: string;
  mode: UiMode;
  modelId: string;
  options: SendOptions;
  preview: string;
  /**
   * 入队那一刻还没发出的附件路径（图片 + 文件）。
   *
   * `options.mediaPaths` 只带图片，文件附件会被 `composePrompt` 拼进正文，所以排队行
   * 想同时显示两类附件就得留一份快照 —— 输入框清空后原列表已经没了。
   */
  attachedPaths?: string[];
}

/**
 * 会话还有任务在跑时，新输入该怎么处理。
 *
 * - `wait`：排到队尾，等当前这一轮（乃至所有并行分支）结束再放行。
 * - `interrupt`：插到队首并取消会话里活着的 run，腾出位置后立刻发出。
 * - `parallel`：不动当前 run，作为并行分支直接发出（并发名额由 daemon 决定）。
 */
export type ComposerBusyBehavior = "wait" | "interrupt" | "parallel";

/**
 * 把设置面板的两个字段收敛成一个行为：`parallel` 是独立档位，
 * 「排队 + 中断」才是立即发送并打断，其余组合一律老实排队。
 * 以前把 `interrupt` 和 `parallel` 当成同一个布尔，导致默认档位悄悄变成并行意图。
 */
export function composerBusyBehavior(
  busyPolicy: "queue" | "parallel" | undefined,
  queuedSendPolicy: "interrupt" | "wait" | undefined,
): ComposerBusyBehavior {
  if (busyPolicy === "parallel") return "parallel";
  return queuedSendPolicy === "interrupt" ? "interrupt" : "wait";
}

/** Entries belonging to the session on screen, in the order they were typed. */
export function queuedForSession<T extends SessionQueued>(queue: readonly T[], sessionId: string): T[] {
  return queue.filter((q) => q.sessionId === sessionId);
}

/** Next entry to send for `sessionId`, or null when it has none queued. */
export function nextQueuedForSession<T extends SessionQueued>(queue: readonly T[], sessionId: string): T | null {
  return queue.find((q) => q.sessionId === sessionId) ?? null;
}

/**
 * True when `sessionId` had a run going and no longer does, which is the moment
 * its queued follow-up should be sent.
 *
 * `seen` carries the previous observation per session and is updated in place. A
 * session observed for the first time never reports idle, so opening an idle task
 * while another one is still working does not trigger a flush.
 */
export function sessionWentIdle(seen: Map<string, boolean>, sessionId: string, runActive: boolean): boolean {
  const wasActive = seen.get(sessionId) ?? false;
  seen.set(sessionId, runActive);
  return wasActive && !runActive;
}

// ---------------------------------------------------------------------------
// Module store (survives Composer unmount during sidebar session loads)
// ---------------------------------------------------------------------------

let queueSeq = 0;
let storeVersion = 0;
/** Flat list keyed by `sessionId` on each row. */
let queueStore: QueuedComposerPayload[] = [];
const runActiveSeen = new Map<string, boolean>();
const storeListeners = new Set<(version: number) => void>();

function bumpStore(): void {
  storeVersion += 1;
  for (const listener of storeListeners) listener(storeVersion);
}

/** Subscribe to queue mutations (any session). */
export function subscribeComposerQueue(listener: (version: number) => void): () => void {
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}

export function readComposerQueue(): readonly QueuedComposerPayload[] {
  return queueStore;
}

export function enqueueComposerItem(
  sessionId: string,
  item: Omit<QueuedComposerPayload, "id" | "sessionId">,
): void {
  if (!sessionId) return;
  queueSeq += 1;
  queueStore = [...queueStore, { ...item, id: queueSeq, sessionId }];
  bumpStore();
}

/** 插到本会话队首：立即发送/打断路径用它，其余条目顺序不变。 */
export function enqueueComposerItemFront(
  sessionId: string,
  item: Omit<QueuedComposerPayload, "id" | "sessionId">,
): void {
  if (!sessionId) return;
  queueSeq += 1;
  const row = { ...item, id: queueSeq, sessionId };
  const firstOfSession = queueStore.findIndex((q) => q.sessionId === sessionId);
  queueStore =
    firstOfSession < 0
      ? [...queueStore, row]
      : [...queueStore.slice(0, firstOfSession), row, ...queueStore.slice(firstOfSession)];
  bumpStore();
}

export function removeComposerQueueItem(id: number): void {
  const next = queueStore.filter((q) => q.id !== id);
  if (next.length === queueStore.length) return;
  queueStore = next;
  bumpStore();
}

/** One-line preview shown in the queue list. */
export function queuePreviewText(prompt: string): string {
  const line = prompt.split("\n").find((l) => l.trim() !== "") ?? prompt;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/**
 * 改排队项的正文与附件。`attachedPaths` 缺省时保持旧行为（只改文字）；给全量列表时
 * 快照与发送源一起回写：图片仍只走 `options.mediaPaths`，文件附件的 mention 在正文里。
 */
export function updateComposerQueueItem(id: number, prompt: string, attachedPaths?: string[]): void {
  const trimmed = prompt.trim();
  if (!trimmed && !(attachedPaths && attachedPaths.length > 0)) return;
  const prev = queueStore.find((q) => q.id === id);
  if (!prev) return;
  if (attachedPaths === undefined) {
    if (prev.prompt === trimmed) return;
  } else if (prev.prompt === trimmed && samePathList(prev.attachedPaths ?? [], attachedPaths)) {
    return;
  }
  queueStore = queueStore.map((q) => {
    if (q.id !== id) return q;
    const next: QueuedComposerPayload = { ...q, prompt: trimmed, preview: queuePreviewText(trimmed) };
    if (attachedPaths) {
      const mediaPaths = attachedPaths.filter(isImagePath);
      next.attachedPaths = [...attachedPaths];
      next.options = { ...q.options, mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined };
    }
    return next;
  });
  bumpStore();
}

function samePathList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

export function shiftComposerQueue(sessionId: string): QueuedComposerPayload | null {
  const next = nextQueuedForSession(queueStore, sessionId);
  if (!next) return null;
  queueStore = queueStore.filter((q) => q.id !== next.id);
  bumpStore();
  return next;
}

/** Drop every queued follow-up for one session (after「全部开始」). */
export function clearComposerQueueSession(sessionId: string): void {
  if (!sessionId) return;
  const next = queueStore.filter((q) => q.sessionId !== sessionId);
  if (next.length === queueStore.length) return;
  queueStore = next;
  bumpStore();
}

/** Idle detection shared across Composer mounts. */
export function composerSessionWentIdle(sessionId: string, runActive: boolean): boolean {
  return sessionWentIdle(runActiveSeen, sessionId, runActive);
}

/** Test helper. */
export function resetComposerQueueStore(): void {
  queueSeq = 0;
  storeVersion = 0;
  queueStore = [];
  runActiveSeen.clear();
  storeListeners.clear();
}

/**
 * Per-session slice of the module queue. Re-renders when any session's queue
 * changes so the bar stays in sync after sidebar navigation.
 */
export function useComposerQueue(sessionId: string | null) {
  const [version, setVersion] = useState(storeVersion);
  useEffect(() => subscribeComposerQueue(setVersion), []);

  const key = sessionId ?? "";
  const queue = useMemo(() => queuedForSession(readComposerQueue(), key), [key, version]);

  const enqueue = useCallback(
    (item: Omit<QueuedComposerPayload, "id" | "sessionId">) => {
      if (!key) return;
      enqueueComposerItem(key, item);
    },
    [key],
  );

  const enqueueFront = useCallback(
    (item: Omit<QueuedComposerPayload, "id" | "sessionId">) => {
      if (!key) return;
      enqueueComposerItemFront(key, item);
    },
    [key],
  );

  const remove = useCallback((id: number) => {
    removeComposerQueueItem(id);
  }, []);

  const update = useCallback((id: number, prompt: string, attachedPaths?: string[]) => {
    updateComposerQueueItem(id, prompt, attachedPaths);
  }, []);

  const shift = useCallback((): QueuedComposerPayload | null => {
    if (!key) return null;
    return shiftComposerQueue(key);
  }, [key]);

  return { queue, enqueue, enqueueFront, remove, update, shift, sessionKey: key };
}
