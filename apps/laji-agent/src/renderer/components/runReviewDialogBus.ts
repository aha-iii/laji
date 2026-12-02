// 「审查变更」弹框的通信总线。与 diffDialogBus 同构：组件模块里只留组件，
// 生产方（App 的桌面事件分流）与唯一消费者（GlobalRunReviewDialog）通过 window 单例对接，
// 这样 HMR 重新实例化模块也不会把两边拆开。

import type { RunReviewFilePayload } from "../../shared/desktop-messages";

export interface RunReviewDialogData {
  /** 主机给的标题，例如「审查变更 — 9 个文件」。 */
  title: string;
  files: RunReviewFilePayload[];
}

/** `""` 算 0 行：空字符串 split 会得到一个空行，把新增/删除行数算成 1。 */
function lines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/, "").split("\n");
}

/** 头尾相同的行裁掉，剩下的就是改动块 —— 足够让审查视图画出高度和 A/M/D 角标。 */
function diffStat(original: string, modified: string): { addedLines: number; removedLines: number } {
  const a = lines(original);
  const b = lines(modified);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tailA = a.length - 1;
  let tailB = b.length - 1;
  while (tailA >= head && tailB >= head && a[tailA] === b[tailB]) {
    tailA -= 1;
    tailB -= 1;
  }
  return { removedLines: Math.max(0, tailA - head + 1), addedLines: Math.max(0, tailB - head + 1) };
}

/**
 * 单文件 diff（主进程推的 `openDiff`，original/modified 已按 checkpoint 或 git 基线算好）
 * 包成审查视图的入参：弹框里就和 changepanel 看到的是同一套渲染。
 */
export function runReviewFromDiff(diff: {
  title: string;
  path: string | null;
  original: string;
  modified: string;
}): RunReviewDialogData {
  return {
    title: diff.title,
    files: [
      {
        path: diff.path ?? diff.title,
        original: diff.original,
        modified: diff.modified,
        ...diffStat(diff.original, diff.modified),
      },
    ],
  };
}

type RunReviewDialogPush = (data: RunReviewDialogData) => void;

interface RunReviewDialogBus {
  push: RunReviewDialogPush | null;
}

function bus(): RunReviewDialogBus {
  const w = window as unknown as { __ndRunReviewBus?: RunReviewDialogBus };
  w.__ndRunReviewBus ??= { push: null };
  return w.__ndRunReviewBus;
}

/** 从渲染器任何位置打开「审查变更」弹框。 */
export function openGlobalRunReview(data: RunReviewDialogData): void {
  bus().push?.(data);
}

/** 注册弹框的入口；返回注销函数。 */
export function registerRunReviewDialog(push: RunReviewDialogPush | null): () => void {
  const b = bus();
  b.push = push;
  return () => {
    if (b.push === push) b.push = null;
  };
}
