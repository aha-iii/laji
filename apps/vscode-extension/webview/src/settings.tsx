// Code 侧设置页：直接挂 Agent 的 SettingsShell / SettingsView（同一份代码），
// 只把 Electron 的 window.nerve.invoke 换成 vscode 扩展的请求-响应桥。
// 样式来自 dist/settings.css（Agent 的 theme.css + app.css），所以观感与 Agent 完全一致。
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

import { I18nContext, makeI18n } from "@laji/agent-renderer/i18n";
import { SettingsShell } from "@laji/agent-renderer/components/SettingsShell";
import type { DesktopSettings } from "@laji/agent-shared/settings";

interface VsCodeApi {
  postMessage(msg: unknown): void;
}
declare const acquireVsCodeApi: () => VsCodeApi;

const vscode = acquireVsCodeApi();
let seq = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();

interface InvokeResult {
  type?: string;
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  settings?: DesktopSettings;
}

function invoke(method: string, params: unknown = {}): Promise<unknown> {
  seq += 1;
  const id = seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    vscode.postMessage({ type: "invoke", id, method, params });
  });
}

// bridge.ts 会轮询 window.nerve（rAF），所以只要在模块求值阶段挂上即可。
(window as unknown as { nerve: unknown }).nerve = {
  platform: /Mac/i.test(navigator.platform) ? "darwin" : "win32",
  invoke,
  postSession: () => {},
  onSessionEvent: () => () => {},
  onDesktopEvent: () => () => {},
};

let pushSettings: (s: DesktopSettings) => void = () => {};

window.addEventListener("message", (ev: MessageEvent) => {
  const msg = ev.data as InvokeResult;
  if (msg?.type === "invokeResult" && typeof msg.id === "number") {
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    if (msg.ok) slot.resolve(msg.result);
    else slot.reject(new Error(msg.error ?? "invoke failed"));
    return;
  }
  if (msg?.type === "state" && msg.settings) pushSettings(msg.settings);
});

function SettingsApp() {
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    pushSettings = (s) => {
      setSettings(s);
      setReady(true);
    };
    void invoke("settings:get")
      .then((s) => {
        setSettings(s as DesktopSettings);
        setReady(true);
      })
      .catch((err: unknown) => {
        console.error("[settings] settings:get failed", err);
        setReady(false);
      });
  }, []);

  const i18n = useMemo(() => makeI18n(settings?.locale ?? "zh-CN"), [settings?.locale]);

  // 主题/语言跟着设置走（Agent 里由 App.tsx 做同一件事）；否则改了看不出变化。
  useEffect(() => {
    const theme = settings?.theme ?? "dark";
    const root = document.documentElement;
    const apply = () => {
      const value =
        theme === "system"
          ? window.matchMedia("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark"
          : theme;
      // CSS 里的主题块是 `[data-theme=…]`（不带 :root），所以写在 body 上同样生效。
      // 这一点对 Code 很关键：宿主把自己的 --vscode-* 写在 <html style>（inline），
      // 而 body 自身的声明优先于从 html 继承来的值，不靠 !important 也能盖住。
      root.dataset.theme = value;
      document.body.dataset.theme = value;
    };
    apply();
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [settings?.theme]);

  if (!settings) {
    return <div className="nd-settings nd-settings-loading">正在读取设置…</div>;
  }

  const save = (next: DesktopSettings) => {
    setSettings(next);
    void invoke("settings:save", { settings: next }).catch((err: unknown) => {
      console.error("[settings] settings:save failed", err);
    });
  };

  return (
    <I18nContext.Provider value={i18n}>
      <SettingsShell
        settings={settings}
        settingsReady={ready}
        onSave={save}
        onClose={() => vscode.postMessage({ type: "close" })}
        onNotify={(level, message) => {
          console.log(`[settings] ${level}: ${message}`);
          vscode.postMessage({ type: "notify", level, message });
        }}
        initialSection="general"
      />
    </I18nContext.Provider>
  );
}

const host = document.getElementById("root");
if (host) createRoot(host).render(<SettingsApp />);
