// Cursor-style settings: left icon nav + right scrollable panels.

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings } from "../../shared/settings";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { SettingsView } from "./SettingsView";

export type SettingsSection = "model" | "appearance";

interface Props {
  settings: DesktopSettings;
  onSave(settings: DesktopSettings): void;
  onClose(): void;
  onNotify(level: "info" | "error", message: string): void;
  /** When set, the model section opens first (e.g. from a run error action). */
  initialSection?: SettingsSection;
  /** Dialog presentation: the dialog header carries the title and close button. */
  inDialog?: boolean;
}

const NAV: Array<{ id: SettingsSection; icon: "shield" | "diff"; labelKey: MessageKey }> = [
  { id: "model", icon: "shield", labelKey: "settings.nav.model" },
  { id: "appearance", icon: "diff", labelKey: "settings.nav.appearance" },
];

export function SettingsShell(props: Props) {
  const t = useT();
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "model");

  return (
    <div className="nd-settings-shell">
      <nav className="nd-settings-nav" aria-label={t("settings.title")}>
        {!props.inDialog && (
          <div className="nd-settings-nav-head">
            <button type="button" className="nd-settings-back" onClick={props.onClose}>
              <Icon name="chevron" size={12} className="chev" />
              {t("settings.back")}
            </button>
            <h2>{t("settings.title")}</h2>
          </div>
        )}
        <ul className="nd-settings-nav-list">
          {NAV.map((item) => (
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
