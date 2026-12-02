// 可撕离活动栏的共享状态工厂。
//
// 终端皮肤与默认皮肤各持一份 store（localStorage key 不同、默认形态不同），
// 但读写/订阅/持久化的逻辑只有这一份 —— 免得两套皮肤各写一遍。
import { useSyncExternalStore } from "react";

export type RailState = {
  /** 渲染层是否输出（终端皮肤的 :rail 用它；默认皮肤的显隐由 settings 决定）。 */
  visible: boolean;
  /** docked = 吸附右缘（文档流内）；float = 撕离悬浮（fixed 定位）。 */
  mode: "docked" | "float";
  /** float 展开态轨的视口坐标（fixed），collapsed 时闲置。 */
  x: number;
  y: number;
  /** float 模式收起态：只显示把手胶囊，点击展开整条轨。 */
  collapsed: boolean;
  /** float 收起态胶囊的视口坐标；undefined = 从未拖过 → 默认右下角。
   *  与 x/y 分开存：「在哪展开就收回到哪」——两个位置各自记忆，互不覆盖。 */
  px?: number;
  py?: number;
};

export interface RailStore {
  get(): RailState;
  set(next: RailState, persist?: boolean): void;
  /** 组件侧订阅（useSyncExternalStore 要求稳定的 subscribe/getSnapshot）。 */
  use(): RailState;
  subscribe(fn: () => void): () => void;
}

/** 读穿 localStorage：坏数据/私密模式一律回落默认值，绝不抛。 */
function read(key: string, initial: RailState): RailState {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return initial;
    const p = JSON.parse(raw) as Partial<RailState>;
    return {
      visible: p.visible !== false,
      mode: p.mode === "float" ? "float" : "docked",
      x: typeof p.x === "number" ? p.x : initial.x,
      y: typeof p.y === "number" ? p.y : initial.y,
      collapsed: p.collapsed ?? initial.collapsed,
      px: typeof p.px === "number" ? p.px : undefined,
      py: typeof p.py === "number" ? p.py : undefined,
    };
  } catch {
    return initial;
  }
}

export function createRailStore(key: string, initial: RailState): RailStore {
  let state = read(key, initial);
  const subs = new Set<() => void>();

  const get = () => state;

  const set = (next: RailState, persist = true) => {
    state = next;
    if (persist) {
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* 私密模式等 localStorage 不可用场景：状态仅在会话内有效 */
      }
    }
    subs.forEach((fn) => fn());
  };

  const subscribe = (fn: () => void) => {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  };

  const use = () => useSyncExternalStore(subscribe, get);

  return { get, set, use, subscribe };
}

/** 默认皮肤：默认是「浮起 + 收起」——右下角工具胶囊，点开才展开成整条轨。
 *  吸附右缘（docked）退化成用户主动选择：双击胶囊、或把浮轨吸回右缘。
 *  key 从 v1 升到 v2：v1 里存的是旧的 docked 展开态，沿用会让老装的机器仍是竖条。 */
export const ndRailStore = createRailStore("laji.nd.rail.v2", {
  visible: true,
  mode: "float",
  x: 0,
  y: 0,
  collapsed: true,
});
