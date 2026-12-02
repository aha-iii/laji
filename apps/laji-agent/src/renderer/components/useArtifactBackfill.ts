import { useEffect, useRef } from "react";

import type { RunView } from "@laji/client-core/shared/model";

import { pendingReplayRunIds } from "../artifacts-backfill";
import { post } from "../bridge";

/**
 * 每帧最多扔出去几条回放请求。
 *
 * 之前这里是一轮一个 120ms 定时器：一次要补几十轮时，光排队等待就是好几秒，
 * 读者看到的是「面板点了没反应，数字一格一格往上爬」。回放本身是并发的 ——
 * 主机对同一轮不会开第二条流（`loadRun` 自带幂等闸门），行落地也按 seq 幂等，
 * 所以这里只需要限「一帧内的条数」，不需要限「什么时候发」。
 */
const PER_FRAME = 8;

/**
 * 产物页打开时把「没读过」的轮次自动要回来。
 *
 * 懒加载历史下，老轮次的行按需回放：帧字节预算挤掉的轮次在渲染端是空轮，
 * 而产物账本只能从行里推。不补的话「全部会话」的数字会随着帧裁剪忽大忽小，
 * 看起来像产物流失了。每轮只请求一次（`requested` 记住），回放回来就出列。
 */
export function useArtifactBackfill(active: boolean, runs: readonly RunView[] | undefined): void {
  const requested = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!active || runs === undefined || runs.length === 0) return;
    const ids = pendingReplayRunIds(runs).filter((id) => !requested.current.has(id));
    if (ids.length === 0) return;
    for (const id of ids) requested.current.add(id);
    let cancelled = false;
    let timer = 0;
    let next = 0;
    const step = () => {
      if (cancelled) return;
      const end = Math.min(next + PER_FRAME, ids.length);
      for (; next < end; next += 1) post({ type: "loadRun", runId: ids[next]! });
      if (next < ids.length) timer = window.setTimeout(step, 0);
    };
    timer = window.setTimeout(step, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, runs]);
}
