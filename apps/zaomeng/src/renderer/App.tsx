// Standalone Zaomeng AI client shell. Phase 1: dark-glass brand shell; the
// full creation stage (sessions, assets, scripts, cuts) wires in with the
// engine integration.

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

const FEATURES: { icon: IconName; label: string }[] = [
  { icon: "sparkles", label: "视频生成" },
  { icon: "canvas", label: "图片生成" },
  { icon: "layers", label: "分镜编排" },
];

export function App() {
  return (
    <div className="zm-app">
      <header className="zm-topbar">
        <span className="zm-brand">
          <Icon name="sparkles" size={18} />
          造梦AI
        </span>
        <span className="zm-sub">视频 · 图片 · 分镜生成</span>
      </header>
      <main className="zm-main">
        <h1 className="zm-hero">你好，今天想要创作什么？</h1>
        <p className="zm-hint">造梦AI 作为独立客户端打开，会话与素材接续主应用。</p>
        <div className="zm-features">
          {FEATURES.map((f) => (
            <div className="zm-feature" key={f.label}>
              <span className="zm-feature-icon">
                <Icon name={f.icon} size={22} />
              </span>
              <span>{f.label}</span>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
