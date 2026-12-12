import { useEffect, useRef, type RefObject } from "react";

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

/**
 * 离屏暂停：预览文档里的 CSS 动画（呼吸光点、脉冲、光扫）不会因为 iframe 滚出视口而停下，
 * 一个会话里攒到三五个预览，就是三五个永不休息的合成层。滚动时 GPU 合成排不上队，
 * 表现就是「滑过内嵌 HTML 那一段，画面一阵一阵地闪」。这里在离屏时通知预览文档
 * 按住所有动画，回到视口再放开——动画是装饰，暂停两百毫秒没人看得出来。
 *
 * 预览带 `sandbox="allow-scripts"`（没有 allow-same-origin），父级碰不到它的 document，
 * 只能靠 postMessage 传话；`load` 后补发一次，避免刚插入时那条消息落到空白文档里。
 */
export function usePreviewVisibilityPause(
  frame: RefObject<HTMLIFrameElement | null>,
  identity: string | null | undefined,
) {  useEffect(() => {
    const el = frame.current;
    let active = true;
    const post = () => {
      el?.contentWindow?.postMessage({ type: "laji:prototype-active", active }, "*");
    };
    if (!el || typeof IntersectionObserver !== "function") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (visible === active) return;
        active = visible;
        post();
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(el);
    el.addEventListener("load", post);
    return () => {
      observer.disconnect();
      el.removeEventListener("load", post);
    };
  }, [frame, identity]);
}

/**
 * 预览高度的跨次记忆。
 *
 * 预览框的初始高度是 CSS 里写死的 320px，而真实内容常常在 400～900 之间。iframe 回授的
 * 那一刻整段会话会往上/往下挪一截；滚上滚下反复经过预览区时，读者看到的就是「位置一直在跳」。
 * 记住上一次量到的高度，下次挂载先按它占位，回授就只剩几十像素的微调。
 * 换窗口宽度会重新换行，高度不可比，所以 key 里带一层宽度档位。
 */
const HEIGHT_STORE_KEY = "laji.previewHeight.v1";

let heightStore: Record<string, number> | undefined;

function loadHeightStore(): Record<string, number> {
  if (heightStore) return heightStore;
  try {
    const raw = localStorage.getItem(HEIGHT_STORE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    heightStore =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, number>) : {};
  } catch {
    heightStore = {};
  }
  return heightStore;
}

function storeId(identity: string): string {
  const bucket = typeof window === "undefined" ? 0 : Math.round(window.innerWidth / 120);
  return `${bucket}:${identity}`;
}

/** 上次量到的高度；没有（或换了宽度、超出上限）就给 undefined，退回 CSS 默认值。 */
export function recallPreviewHeight(identity: string): number | undefined {
  if (typeof localStorage === "undefined") return undefined;
  const value = loadHeightStore()[storeId(identity)];
  return typeof value === "number" && value > 0 && value <= MAX_PREVIEW_HEIGHT ? value : undefined;
}

export function rememberPreviewHeight(identity: string, height: number): void {
  if (typeof localStorage === "undefined" || !Number.isFinite(height) || height <= 0) return;
  const store = loadHeightStore();
  const id = storeId(identity);
  if (store[id] === height) return;
  store[id] = height;
  try {
    localStorage.setItem(HEIGHT_STORE_KEY, JSON.stringify(store));
  } catch {
    /* 配额满 / 隐私模式：记忆只是锦上添花，写不进去不影响预览 */
  }
}
