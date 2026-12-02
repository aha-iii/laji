// 撕离活动栏（V2）的共享状态：可见性 / 吸附模式 / 悬浮坐标。
// TerminalSessionView 的 :rail 命令与 App 壳层的 TtyFloatRail 通过这里解耦，
// 避免为「隐藏/唤回工具条」扩 SessionViewProps 契约。localStorage 持久化。
//
// 状态机本体在 components/rail-store.ts（默认皮肤共用同一份）；这里只保留终端皮肤的
// 实例与既有导出名，调用方无需改动。
import { createRailStore, type RailState } from "../rail-store";

export type TtyRailState = RailState;

// v7：清掉被假宽度污染的 px/py（裸 div 帧 offsetWidth≈全屏宽 → px≈0）。
export const ttyRailStore = createRailStore("laji.tty.rail.v7", {
  visible: true,
  mode: "float",
  x: 0,
  y: 0,
  collapsed: true,
});

export const getTtyRailState = ttyRailStore.get;
export const setTtyRailState = ttyRailStore.set;
export const subscribeTtyRail = ttyRailStore.subscribe;
/** 组件侧订阅（useSyncExternalStore 要求稳定的 subscribe/getSnapshot）。 */
export const useTtyRailState = ttyRailStore.use;

/** :rail —— 切换可见性，返回切换后的值供命令行回执。 */
export function toggleTtyRailVisible(): boolean {
  const visible = !ttyRailStore.get().visible;
  ttyRailStore.set({ ...ttyRailStore.get(), visible });
  return visible;
}

/** :rail reset —— 清空记忆坐标（含误拖+磁吸写进去的），回到默认位：float 收起、右下角。 */
export function resetTtyRailPosition(): void {
  ttyRailStore.set({
    ...ttyRailStore.get(),
    mode: "float",
    collapsed: true,
    x: 0,
    y: 0,
    px: undefined,
    py: undefined,
  });
}
