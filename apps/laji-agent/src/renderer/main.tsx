import "./browser-boot";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { App } from "./App";
import { installScopedSelectAll } from "./select-all-scope";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { onHostMessage, post } from "./bridge";
import { markBrowserHost } from "./browser-host";
import { installBrowserBridge } from "./web-bridge";
import { installVisualPlugins, installWebExtensions } from "./visual-plugins";

markBrowserHost();
installBrowserBridge();
installScopedSelectAll();

configureHostBridge(post, onHostMessage);
// Order matters: theme variables first, then the chat styles shared with the VS
// Code extension (they consume `--laji-*`), then desktop-only chrome.
import "./theme.css";
import "@laji/ui/styles.css";
import "@laji/markdown-render/styles.css";
import "@laji/ui/ui-styles.css";
import "@nerve-ext/webview/styles.css";
import "@nerve-ext/webview/ui-styles.css";
import "./app.css";
import "./explorer-tree.css";
import "./browser-host.css";
import "./editor-shell.css";
import "./host-panel.css";
// 皮肤样式必须排在内置样式之后：它们覆盖上面所有样式表的语义变量。
import "@laji/ui/skins/terminal/terminal.css";
import "@laji/ui/skins/glass/glass.css";
import "@laji/ui/skins/aurora/aurora.css";
import "@laji/ui/skins/whale-pond/whale-pond.css";
import "@laji/ui/skins/afterglow/afterglow.css";
import "@laji/ui/skins/studio/studio.css";
import "@laji/ui/skins/studio/studio-v8.css";
import "@laji/ui/skins/studio/studio-timeline.css";
import "@laji/ui/skins/studio/studio-agent.css";
// mystic / food 不再内置：组件骨架仍编译进 exe，CSS 由皮肤包（userData/skins/）注入。

const root = document.getElementById("root");
if (!root) {
  throw new Error("renderer root element missing");
}
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary variant="fatal">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// DSH 风格客户端插件（laji-plugin://）要在两件事之后才挂：样式表生效（玻璃桥接要读
// 生效的 `--laji-*` 表面色），以及 React 首次提交（停用时回滚靠「body 里哪些节点是
// 新的」判断，若在挂载前拍快照，应用自己的 DOM 会被当成插件新增节点删掉）。
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    void installVisualPlugins();
    // 外部市场装来的 UI 插件（挂件/宠物/背景）排在视觉插件之后：它们可能很重，
    // 不该拖慢界面首帧，也不该抢在应用自己的插件前面改 DOM。
    void installWebExtensions();
  });
});
