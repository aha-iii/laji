// 插件交出来的「入口」——一颗图标，点了就打开它自己的设置面板。
//
// 为什么需要这层：`dsh-notify` 原来自己往 body 插一颗 `position:fixed` 的铃铛钉在
// 窗口右上角，`dsh-whale-pond` 也一样插齿轮。插件各插各的，代价落在宿主身上：
// 顶栏拖动区要按 id 逐个扣掉、弹框打开时要把它们压回层级之下（见 app.css 里
// 那两段补丁注释），位置和样式还各写一套。
//
// 所以入口由插件声明、宿主来画：插件只交出 `{ label, icon, open() }`，画在哪由
// 宿主决定（现在是右缘活动栏底的插件托盘），位置、层级、主题、拖动全都跟着宿主走。
import * as React from "react";

/** 宿主画给插件入口的数据：只读，插件改不了自己的位置和样式。 */
export interface PluginEntry {
  /** 宿主侧唯一键：`<插件 id>#<entry id>`。 */
  key: string;
  ownerId: string;
  id: string;
  /** 提示文字（鼠标悬停 / 无障碍名）。 */
  label: string;
  /** 宿主图标名，认不出就用 `plug`。 */
  icon: string;
  /** 非零时在图标右上角点一个红点（未读数 / 有东西待看）。 */
  badge: number;
  /** 插件能把它的设置面板直接画进宿主的容器（插件中心右侧）。 */
  embed: boolean;
}

export interface PluginEntryInput {
  /** 插件内唯一，用来在同一个插件里区分多个入口。 */
  id: string;
  label: string;
  icon?: string;
  open(): void;
  /**
   * 可选：把设置面板画进宿主给的容器（插件中心的右半边），返回清理函数。
   * 插件中心有这块就不再另开浮层；没给就只能 `open()` 单独弹。
   */
  mount?(container: HTMLElement): void | (() => void);
}

/** `register()` 的返回值：插件拿它更新红点或收回入口。 */
export interface PluginEntryHandle {
  setBadge(count: number): void;
  dispose(): void;
}

interface Slot {
  view: PluginEntry;
  open(): void;
  mount?(container: HTMLElement): void | (() => void);
}

const slots = new Map<string, Slot>();
let snapshot: PluginEntry[] = [];
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = Array.from(slots.values(), (slot) => slot.view);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 插件注册一个入口。同一个 `ownerId + id` 再注册一次就是覆盖（重新启用插件时
 * 不必先收回），返回值记得在卸载时 `dispose()` —— `apply` 返回的清理函数里调。
 */
export function registerPluginEntry(ownerId: string, input: PluginEntryInput): PluginEntryHandle {
  const key = `${ownerId}#${input.id}`;
  slots.set(key, {
    view: {
      key,
      ownerId,
      id: input.id,
      label: input.label,
      icon: input.icon ?? "plug",
      badge: 0,
      embed: typeof input.mount === "function",
    },
    open: input.open,
    mount: input.mount,
  });
  publish();
  return {
    setBadge(count: number) {
      const slot = slots.get(key);
      if (slot === undefined) return;
      const next = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      if (slot.view.badge === next) return;
      slot.view = { ...slot.view, badge: next };
      publish();
    },
    dispose() {
      if (slots.delete(key)) publish();
    },
  };
}

/** 收回某个插件留下的全部入口（插件停用 / 加载失败时兜底）。 */
export function dropPluginEntries(ownerId: string): void {
  let dropped = false;
  for (const [key, slot] of slots) {
    if (slot.view.ownerId !== ownerId) continue;
    slots.delete(key);
    dropped = true;
  }
  if (dropped) publish();
}

/** 宿主点了某个入口：交给插件自己开面板。插件抛错不该连累宿主。
 *  返回是否真的有入口可开（`false` = 该插件没装/没加载，调用方自己决定回退）。 */
export function openPluginEntry(key: string): boolean {
  const slot = slots.get(key);
  if (slot === undefined) return false;
  try {
    slot.open();
    return true;
  } catch (err) {
    console.warn(`[plugin] ${key} 的入口打不开：`, err instanceof Error ? err.message : err);
    return false;
  }
}

/** 插件中心右侧：把插件自己的面板画进容器，返回拆掉的清理函数。 */
export function mountPluginEntry(key: string, container: HTMLElement): () => void {
  const slot = slots.get(key);
  if (slot?.mount === undefined) return () => {};
  try {
    const cleanup = slot.mount(container);
    return typeof cleanup === "function" ? cleanup : () => {};
  } catch (err) {
    console.warn(`[plugin] ${key} 的设置面板挂不上：`, err instanceof Error ? err.message : err);
    return () => {};
  }
}

/** 托盘订阅这份清单：插件启用 / 停用 / 换红点都会立刻反映到栏上。 */
export function usePluginEntries(): PluginEntry[] {
  return React.useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
}

/** 测试与开发期自检用：直接把注册表摊平（不参与渲染）。 */
export function listPluginEntries(): PluginEntry[] {
  return snapshot;
}
