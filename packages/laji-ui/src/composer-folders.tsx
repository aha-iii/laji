/**
 * 落下文件夹后的「引用为只读目录 / 打开成工作区」询问通道。
 *
 * 会话页有好几套实现（内置 `ChatView`、terminal / mystic / food / studio 皮肤，还有
 * 侧栏里的 Agent 面板），逐个 view 把这组回调 prop 下去等于每次新增皮肤都漏一遍。
 * 宿主（App）在根部 `ComposerFoldersProvider` 注入一次，`Composer` 直接从 context 取；
 * prop 仍然优先，方便只接了 props 的宿主继续用。
 */
import { createContext, useContext } from "react";

export type ComposerFolderIntent = "reference" | "workspace";

/** 一个已登记的外部目录及其读写模式。`write` 同时放宽读、写与沙箱可写根。 */
export interface ComposerDirScope {
  path: string;
  mode: "read" | "write";
}

export interface ComposerFoldersValue {
  /** 刚落下、还等用户选的那批目录（绝对路径）。 */
  pending: readonly string[];
  /** 已声明的只读引用目录；工作区级，所有 Composer 共享。 */
  referenceDirs: readonly string[];
  /**
   * 带模式的完整登记表（沙箱档位菜单的「可写目录」区用）。
   * `undefined` = 宿主未接线，那块不渲染。
   */
  referenceScopes?: readonly ComposerDirScope[];
  /** 弹系统目录选择器把新目录登记进来（默认只读）。 */
  addScope?(): void;
  setScopeMode?(path: string, mode: "read" | "write"): void;
  removeScope?(path: string): void;
  resolve(dirs: readonly string[], intent: ComposerFolderIntent): void;
  dismiss(): void;
  remove(dir: string): void;
  /** 在系统文件管理器里定位这个目录（可能在工作区外，所以走绝对路径那条 IPC）。 */
  reveal(dir: string): void;
}

const ComposerFoldersContext = createContext<ComposerFoldersValue | null>(null);

export const ComposerFoldersProvider = ComposerFoldersContext.Provider;

export function useComposerFolders(): ComposerFoldersValue | null {
  return useContext(ComposerFoldersContext);
}
