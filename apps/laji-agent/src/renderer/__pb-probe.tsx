// 临时探针（验证完即删）：孤立渲染真实的 PluginBar，验证胶囊/展开/点击/Esc 全链路。
// CSS 走 main.tsx 同一条引入链，保证 `.nd-plugin-bar*` 样式与真实环境一致。
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./theme.css";
import "@laji/ui/styles.css";
import "@laji/ui/ui-styles.css";
import "@nerve-ext/webview/styles.css";
import "./app.css";

import { registerPluginEntry } from "./plugin-entries";
import { PluginBar } from "./components/PluginBar";

registerPluginEntry("com.nerve.xiaoxiao-pet-manager", {
  id: "main",
  label: "小小桌宠",
  icon: "palette",
  open() {
    window.dispatchEvent(new CustomEvent("pb-opened", { detail: "xiaoxiao" }));
  },
});
registerPluginEntry("com.nerve.dsh-notify", {
  id: "main",
  label: "通知",
  icon: "bell",
  open() {
    window.dispatchEvent(new CustomEvent("pb-opened", { detail: "notify" }));
  },
});
registerPluginEntry("com.nerve.dsh-whale-pond", {
  id: "main",
  label: "鲸鱼池",
  icon: "layers",
  open() {
    window.dispatchEvent(new CustomEvent("pb-opened", { detail: "whale-pond" }));
  },
});
registerPluginEntry("com.nerve.task-center", {
  id: "main",
  label: "任务中心",
  icon: "skill",
  open() {
    window.dispatchEvent(new CustomEvent("pb-opened", { detail: "task" }));
  },
});
const notify = registerPluginEntry("com.nerve.ai-search", {
  id: "main",
  label: "AI 搜索",
  icon: "search",
  open() {
    window.dispatchEvent(new CustomEvent("pb-opened", { detail: "search" }));
  },
});
notify.setBadge(3);

// 仿会话页结构：.nd-column > .workspace-center > (.composer + PluginBar)。
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <div className="nd-column" style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <div className="workspace-symmetric" style={{ flex: 1, display: "grid", gridTemplateRows: "1fr auto" }}>
        <div className="chat-rail-stage" />
        <div className="workspace-center">
          <div className="composer">
            <div className="composer-box" style={{ minHeight: 96, border: "1px solid var(--nd-border)", borderRadius: 12 }}>
              <div className="composer-toolbar" style={{ padding: 12 }}>
                <span style={{ color: "var(--laji-descriptionForeground)", fontSize: 13 }}>写点什么</span>
              </div>
            </div>
          </div>
          <PluginBar />
        </div>
      </div>
    </div>
  </StrictMode>,
);
