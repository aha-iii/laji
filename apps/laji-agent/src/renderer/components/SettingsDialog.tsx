// Settings as a modal dialog: keeps the existing shell (left nav + scrollable
// panel) but floats it over the current view instead of replacing the route's
// page. Sections, save and the model toolbar all stay the same.

import { useEffect } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings } from "../../shared/settings";
import { useT } from "../i18n";
import { SettingsShell } from "./SettingsShell";
import type { SettingsSection } from "./SettingsShell";
import type { SettingsArchiveData } from "./SettingsView";

interface Props {
  settings: DesktopSettings;
  settingsReady?: boolean;
  onSave(settings: DesktopSettings): void;
  onClose(): void;
  onNotify(level: "info" | "error", message: string): void;
  /** When set, the model section opens first (e.g. from a run error action). */
  initialSection?: SettingsSection;
  /** 「已归档的聊天」页的数据与动作。 */
  archive?: SettingsArchiveData;
}

export function SettingsDialog(props: Props) {
  const t = useT();
  const { onClose } = props;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="nd-overlay nd-overlay-center nd-settings-overlay" onMouseDown={onClose}>
      <div
        className="nd-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-settings-dialog-head">
          <span className="nd-settings-dialog-title">
            <Icon name="settings" size={14} />
            {t("settings.title")}
          </span>
          <button
            type="button"
            className="icon-btn nd-settings-dialog-close"
            title={t("settings.close")}
            aria-label={t("settings.close")}
            onClick={onClose}
          >
            <Icon name="x" size={14} />
          </button>
        </header>
        <SettingsShell {...props} inDialog />
      </div>
    </div>
  );
}
