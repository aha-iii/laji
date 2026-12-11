// Standalone Zaomeng AI client window. Loaded in its own BrowserWindow (see
// `src/main/zaomeng-window.ts`); this shell mirrors the Agent bridge/settings
// wiring but owns its own layout. The full creation stage is wired in next.

import { useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { IconName } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings } from "../shared/settings";
import { DEFAULT_SETTINGS, builtinSkinTheme, resolveTheme } from "../shared/settings";
import { invoke, onDesktopEvent, whenBridgeReady } from "./bridge";
import { makeI18n } from "./i18n";

function initialSystemDark(): boolean {
  if (typeof matchMedia !== "function") return true;
  return matchMedia("(prefers-color-scheme: dark)").matches;
}

export function ZaomengApp() {
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [systemDark, setSystemDark] = useState(initialSystemDark);

  useEffect(() => {
    let off = () => {};
    void (async () => {
      const b = await whenBridgeReady();
      document.documentElement.dataset.platform = b.platform;
      off = onDesktopEvent((ev) => {
        if (ev.type === "settings") setSettings(ev.settings);
        if (ev.type === "systemTheme") setSystemDark(ev.dark);
      });
      setSettings(await invoke("settings:get", {}));
    })();
    return () => off();
  }, []);

  const resolved = settings ?? DEFAULT_SETTINGS;
  const theme =
    builtinSkinTheme(resolved.workbenchSkin, resolved.workbenchSkinAccent) ?? resolveTheme(resolved.theme, systemDark);
  const i18n = useMemo(() => makeI18n(resolved.locale), [resolved.locale]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = resolved.locale;
  }, [resolved.locale]);

  const features: { icon: IconName; label: string }[] = [
    { icon: "sparkles", label: i18n.t("zaomeng.feature.video") },
    { icon: "canvas", label: i18n.t("zaomeng.feature.image") },
    { icon: "layers", label: i18n.t("zaomeng.feature.storyboard") },
  ];

  return (
    <div className="zm-app">
      <header className="zm-topbar">
        <span className="zm-brand">
          <Icon name="sparkles" size={18} />
          {i18n.t("launchpad.name.zaomeng")}
        </span>
        <span className="zm-sub">{i18n.t("launchpad.desc.zaomeng")}</span>
      </header>
      <main className="zm-main">
        <h1 className="zm-hero">{i18n.t("zaomeng.hero")}</h1>
        <p className="zm-hint">{i18n.t("zaomeng.hint")}</p>
        <div className="zm-features">
          {features.map((f) => (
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
