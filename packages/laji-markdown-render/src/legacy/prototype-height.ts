import { useRef } from "react";

/** 预览 iframe 的高度上限（再高就内部滚动）。 */
export const MAX_PREVIEW_HEIGHT = 1200;

/**
 * 认作「真实内容增长」的最小步长。
 *
 * 原型页里凡是跟着视口走的写法（`min-height: 100vh`、`height: 100vh`、
 * `documentElement.scrollHeight`、`innerHeight`）都会把 iframe 此刻的高度当成内容上报，
 * 形成「报高 → iframe 变高 → 再报更高」的回授：每帧只涨 1～2px，却永远不收敛，
 * 用户看到的就是预览框一路往下长、底下多出一大片空白。
 * 真实的内容变化（换变体、展开面板、字体回排）一次远大于 4px。
 */
const GROWTH_EPSILON = 4;

/**
 * 高度收口器：吃掉视口回授，放行真实增长。
 *
 * - 第一次上报直接认；
 * - 变小一律认（内容缩短、切换变体）；
 * - 变大超过 4px 认；
 * - 0～4px 的小幅变大先压住；若**同一个值**再次出现，说明页面确实停在那儿，就认下来
 *   —— 动画慢慢把面板撑开的场景不会被这道闸卡死。
 */
export class PrototypeHeightGate {
  private accepted: number | undefined;
  /** 上一次见到的值（不管认没认），用来算增量：回授每步只涨 2px，
   *  拿「已接受值」当基准的话攒到第三帧就会越过阈值溜过去。 */
  private lastSeen: number | undefined;

  accept(next: number): number | undefined {
    const accepted = this.accepted;
    const previous = this.lastSeen;
    this.lastSeen = next;
    if (accepted === undefined || previous === undefined) {
      this.accepted = next;
      return next;
    }
    if (next <= accepted) {
      this.accepted = next;
      return next;
    }
    /* 同一个值重复出现：页面真的停在那儿，不是视口回授（回授永远在变）。 */
    if (next === previous) {
      this.accepted = next;
      return next;
    }
    if (next - previous > GROWTH_EPSILON) {
      this.accepted = next;
      return next;
    }
    return undefined;
  }

  reset() {
    this.accepted = undefined;
    this.lastSeen = undefined;
  }
}

/** iframe 换内容时闸门要跟着归零，否则新页面会被上一页的高度卡住。 */
export function usePrototypeHeightGate(identity: string | null | undefined) {
  const gate = useRef(new PrototypeHeightGate());
  const seen = useRef<string | null | undefined>(identity);
  if (seen.current !== identity) {
    seen.current = identity;
    gate.current.reset();
  }
  return gate;
}
