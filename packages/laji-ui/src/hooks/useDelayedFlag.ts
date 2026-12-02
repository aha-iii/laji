// 「这件事持续超过 N 毫秒了吗？」——只用来决定什么时候补一句说明。
//
// 用途：骨架行先上屏（不闪），只有当它迟迟不消失时才加文字。反过来的做法——一挂载就写字——
// 在正常的几十毫秒加载里只会闪一下，比不写更糟。

import { useEffect, useState } from "react";

/** True once `active` has stayed true for `delayMs`; false again as soon as `active` is. */
export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);

  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);

  return active && elapsed;
}
