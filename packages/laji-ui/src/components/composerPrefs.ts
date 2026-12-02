import { createContext, useContext } from "react";

/**
 * 输入框工具栏可隐藏控件（设置 → 通用 → 输入框工具栏）。
 * 宿主在根部 Provide 一次，Composer 内部直接消费，避免多层 props 钻透。
 */
export interface ComposerHiddenControls {
  /** 记忆档位（书签图标）。 */
  memory: boolean;
  /** 沙箱 scope 下拉。 */
  sandbox: boolean;
  /** 模式（Q&A / Code / Plan）。 */
  mode: boolean;
}

export const DEFAULT_COMPOSER_HIDDEN: ComposerHiddenControls = {
  memory: false,
  sandbox: false,
  mode: false,
};

export const ComposerHiddenContext = createContext<ComposerHiddenControls>(DEFAULT_COMPOSER_HIDDEN);

export function useComposerHidden(): ComposerHiddenControls {
  return useContext(ComposerHiddenContext);
}
