// Cursor-style settings: left icon nav + right scrollable panels.

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings } from "../../shared/settings";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { SettingsView } from "./SettingsView";
import type { SettingsArchiveData } from "./SettingsView";

export type SettingsSection =
  | "general"
  | "appearance"
  | "skin"
  | "model"
  | "conversation"
  | "userRules"
  | "memory"
  | "archived"
  | "security"
  | "computerUse"
  | "runtime"
  | "plan";

interface Props {
  settings: DesktopSettings;
  settingsReady?: boolean;
  onSave(settings: DesktopSettings): void;
  onClose(): void;
  onNotify(level: "info" | "error", message: string): void;
  /** When set, the model section opens first (e.g. from a run error action). */
  initialSection?: SettingsSection;
  /** Dialog presentation: the dialog header carries the title and close button. */
  inDialog?: boolean;
  /** 已归档的聊天页所需数据，原样转给 `SettingsView`。 */
  archive?: SettingsArchiveData;
}

// Ordered the way the app is configured: basics and personalization first, then AI behaviour,
// then system-level controls, with account and billing last.
const NAV: Array<{
  id: SettingsSection;
  icon: "settings" | "event" | "message" | "sparkles" | "file" | "bookmark" | "layers" | "history" | "shield" | "monitor" | "shirt" | "archive";
  labelKey: MessageKey;
  /** 先隐藏入口：页面代码保留，只是不再出现在左侧导航里。 */
  hidden?: boolean;
}> = [
  { id: "general", icon: "settings", labelKey: "settings.nav.general" },
  { id: "appearance", icon: "layers", labelKey: "settings.nav.appearance" },
  { id: "skin", icon: "shirt", labelKey: "settings.nav.skin" },
  { id: "model", icon: "sparkles", labelKey: "settings.nav.model" },
  { id: "conversation", icon: "message", labelKey: "settings.nav.conversation" },
  { id: "userRules", icon: "file", labelKey: "settings.nav.userRules" },
  { id: "memory", icon: "bookmark", labelKey: "settings.nav.memory" },
  // 归档会话的完整列表：侧栏底部那个分组只看得到当前取回的会话，这里才是全量。
  { id: "archived", icon: "archive", labelKey: "settings.nav.archived" },
  { id: "security", icon: "shield", labelKey: "settings.nav.security" },
  { id: "computerUse", icon: "monitor", labelKey: "settings.nav.computerUse" },
  { id: "runtime", icon: "history", labelKey: "settings.nav.runtime" },
  { id: "plan", icon: "event", labelKey: "settings.nav.plan", hidden: true },
];

const VISIBLE_NAV = NAV.filter((item) => !item.hidden);

export function SettingsShell(props: Props) {
  const t = useT();
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "general");

  return (
    <div className="nd-settings-shell">
      <nav className="nd-settings-nav" aria-label={t("settings.title")}>
        {!props.inDialog && (
          <div className="nd-settings-nav-head">
            <h2>{t("settings.title")}</h2>
          </div>
        )}
        <ul className="nd-settings-nav-list">
          {VISIBLE_NAV.map((item) => (
            <li key={item.id}>
              <button type="button" className={`nd-settings-nav-item ${section === item.id ? "active" : ""}`} onClick={() => setSection(item.id)}>
                <Icon name={item.icon} size={14} />
                <span>{t(item.labelKey)}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="nd-settings-panel">
        <SettingsView {...props} section={section} embedded />
      </div>
    </div>
  );
}
