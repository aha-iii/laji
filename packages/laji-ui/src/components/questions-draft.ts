import { useSyncExternalStore } from "react";

/**
 * 同一道提问会同时挂两张卡：时间线里那张，和右下角审批坞里那张。
 * 草稿（当前页 / 每页勾选 / 已答的页 / 收起态）只能按 callId 存一份，
 * 否则两边各点各的：在坞里选完翻页，回到时间线那张还是空白。
 */
export interface QuestionsPageDraft {
  selectedIds: string[];
  custom: string;
}

export interface QuestionsDraft {
  page: number;
  selections: QuestionsPageDraft[];
  answers: string[];
  collapsed: boolean;
}

export const EMPTY_PAGE_DRAFT: QuestionsPageDraft = Object.freeze({
  selectedIds: Object.freeze([]) as unknown as string[],
  custom: "",
});

const EMPTY_DRAFT: QuestionsDraft = Object.freeze({
  page: 0,
  selections: Object.freeze([]) as unknown as QuestionsPageDraft[],
  answers: Object.freeze([]) as unknown as string[],
  collapsed: false,
});

/** 已经裁决完的提问不会再渲染输入卡；留个上限，别让长会话把草稿攒起来。 */
const MAX_DRAFTS = 50;

const drafts = new Map<string, QuestionsDraft>();
const listeners = new Map<string, Set<() => void>>();

/** `runId` 也进 key：不同会话可能撞 callId，草稿不该串。 */
export function questionsDraftKey(runId: string, callId: string): string {
  return `${runId}:${callId}`;
}

function notify(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const listener of Array.from(set)) listener();
}

/** 卡片与测试都用这一份订阅；`useQuestionsDraft` 只是把它包成 hook。 */
export function subscribeQuestionsDraft(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(key);
  };
}

/**
 * 写草稿：`produce` 返回 `prev` 或 `null` 表示没变，不触发重渲染
 * （两张卡都在 effect 里补行，必须能判空）。
 */
export function patchQuestionsDraft(
  key: string,
  produce: (prev: QuestionsDraft) => QuestionsDraft | null,
): void {
  const prev = drafts.get(key) ?? EMPTY_DRAFT;
  const next = produce(prev);
  if (!next || next === prev) return;
  if (!drafts.has(key) && drafts.size >= MAX_DRAFTS) {
    const oldest = drafts.keys().next();
    if (!oldest.done) drafts.delete(oldest.value);
  }
  drafts.set(key, next);
  notify(key);
}

/** 当前草稿（未写过就是空草稿）；两张卡和调试/测试都读这一份。 */
export function readQuestionsDraft(key: string): QuestionsDraft {
  return drafts.get(key) ?? EMPTY_DRAFT;
}

export function forgetQuestionsDraft(key: string): void {
  if (!drafts.delete(key)) return;
  notify(key);
}

/** 两张卡各自订阅同一份草稿，任一边的点击都会让另一边立刻跟上。 */
export function useQuestionsDraft(key: string): QuestionsDraft {
  return useSyncExternalStore(
    (listener) => subscribeQuestionsDraft(key, listener),
    () => drafts.get(key) ?? EMPTY_DRAFT,
    () => EMPTY_DRAFT,
  );
}
