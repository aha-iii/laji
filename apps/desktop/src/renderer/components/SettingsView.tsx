// Settings page (in-window route): model and appearance. The API key is
// write-only from here: the renderer never receives the stored value.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings, Locale, ThemePreference } from "../../shared/settings";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import type { SettingsSection } from "./SettingsShell";
import { ModelSection } from "./ModelSection";

interface Props {
  settings: DesktopSettings;
  onSave(settings: DesktopSettings): void;
  onClose(): void;
  onNotify(level: "info" | "error", message: string): void;
  /** When set, only this section is shown (Cursor-style settings shell). */
  section?: SettingsSection;
  /** Hide the top back/save bar; shell provides navigation. */
  embedded?: boolean;
}

const THEMES: ThemePreference[] = ["system", "light", "dark"];
const LOCALES: Locale[] = ["zh-CN", "en"];
export function SettingsView({ settings, onSave, onClose, onNotify, section, embedded = false }: Props) {
  const t = useT();
  const [draft, setDraft] = useState<DesktopSettings>(settings);
  const show = (s: SettingsSection) => section === undefined || section === s;

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const patch = (p: Partial<DesktopSettings>) => {
    setDraft((d) => ({ ...d, ...p }));
  };

  const save = (override?: Partial<DesktopSettings>) => {
    onSave({ ...draft, ...override });
  };

  return (
    <div className={`nd-settings ${embedded ? "embedded" : ""}`}>
      <div className="nd-settings-inner">
        {!embedded && (
          <div className="nd-inline">
            <button className="btn btn-secondary btn-sm" onClick={onClose}>
              <Icon name="chevron" size={11} className="chev" /> {t("settings.back")}
            </button>
            <h2>{t("settings.title")}</h2>
            <span className="spacer" style={{ flex: 1 }} />
            <button className="btn btn-primary btn-sm" onClick={() => save()}>
              {t("settings.save")}
            </button>
          </div>
        )}
        {embedded && (
          <div className="nd-settings-panel-head">
            <h2>{t(`settings.nav.${section ?? "model"}` as MessageKey)}</h2>
            <div className="nd-settings-panel-actions">
              {section === "model" ? <span id="nd-settings-model-toolbar" /> : null}
              <button className="btn btn-primary btn-sm" onClick={() => save()}>
                {t("settings.save")}
              </button>
            </div>
          </div>
        )}

        {show("model") && (
          <ModelSection embedded={embedded} draft={draft} onPatch={patch} onSave={save} onNotify={onNotify} />
        )}

        {show("appearance") && (
        <section>
          <h3>{t("settings.section.appearance")}</h3>
          <div className="nd-field">
            <label htmlFor="s-theme">{t("settings.theme")}</label>
            <select id="s-theme" className="nd-select" value={draft.theme} onChange={(e) => patch({ theme: e.target.value as ThemePreference })}>
              {THEMES.map((th) => (
                <option key={th} value={th}>
                  {t(`settings.theme.${th}` as MessageKey)}
                </option>
              ))}
            </select>
          </div>
          <div className="nd-field">
            <label htmlFor="s-locale">{t("settings.locale")}</label>
            <select id="s-locale" className="nd-select" value={draft.locale} onChange={(e) => patch({ locale: e.target.value as Locale })}>
              {LOCALES.map((l) => (
                <option key={l} value={l}>
                  {l === "zh-CN" ? "简体中文" : "English"}
                </option>
              ))}
            </select>
          </div>
        </section>
        )}

      </div>
    </div>
  );
}
