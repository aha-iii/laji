import type { DesktopSettings } from "../../shared/settings";
import type { UiMode } from "@laji/client-core/shared/model";
import { floatToolsAvailable } from "../dev-mode";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

const MODES: UiMode[] = ["ask", "auto", "readonly", "plan"];

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
}

export function GeneralSettings({ draft, onCommit }: Props) {
  const t = useT();
  const tabs: SettingsTab[] = [
    {
      id: "startup",
      label: t("settings.general.group.startup"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.general.autoStart")}
            hint={t("settings.general.autoStart.hint")}
            checked={draft.autoStartDaemon}
            onChange={(autoStartDaemon) => onCommit({ autoStartDaemon })}
          />
          <ToggleRow
            title={t("settings.general.tray")}
            hint={t("settings.general.tray.hint")}
            checked={draft.minimizeToTray}
            onChange={(minimizeToTray) => onCommit({ minimizeToTray })}
          />
          <ToggleRow
            title={t("settings.general.telemetry")}
            hint={t("settings.general.telemetry.hint")}
            checked={draft.telemetry}
            onChange={(telemetry) => onCommit({ telemetry })}
          />
        </div>
      ),
    },
    {
      id: "ui",
      label: t("settings.general.group.ui"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.general.sessionNav")}
            hint={t("settings.general.sessionNav.hint")}
            checked={draft.showSessionNav}
            onChange={(showSessionNav) => onCommit({ showSessionNav })}
          />
          {floatToolsAvailable() && (
            <ToggleRow
              title={t("settings.general.floatTools")}
              hint={t("settings.general.floatTools.hint")}
              checked={draft.showFloatToolRail}
              onChange={(showFloatToolRail) => onCommit({ showFloatToolRail })}
            />
          )}
          <ToggleRow
            title={t("settings.general.turnNav")}
            hint={t("settings.general.turnNav.hint")}
            checked={draft.showTurnNav}
            onChange={(showTurnNav) => onCommit({ showTurnNav })}
          />
        </div>
      ),
    },
    {
      id: "topbar",
      label: t("settings.general.group.topbar"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.general.topbar.leftPane")}
            hint={t("settings.general.topbar.leftPane.hint")}
            checked={draft.topbarHidden.leftPane}
            onChange={(leftPane) => onCommit({ topbarHidden: { ...draft.topbarHidden, leftPane } })}
          />
          <ToggleRow
            title={t("settings.general.topbar.rightPane")}
            hint={t("settings.general.topbar.rightPane.hint")}
            checked={draft.topbarHidden.rightPane}
            onChange={(rightPane) => onCommit({ topbarHidden: { ...draft.topbarHidden, rightPane } })}
          />
          <ToggleRow
            title={t("settings.general.topbar.rename")}
            hint={t("settings.general.topbar.rename.hint")}
            checked={draft.topbarHidden.rename}
            onChange={(rename) => onCommit({ topbarHidden: { ...draft.topbarHidden, rename } })}
          />
          <ToggleRow
            title={t("settings.general.topbar.openCode")}
            hint={t("settings.general.topbar.openCode.hint")}
            checked={draft.topbarHidden.openCode}
            onChange={(openCode) => onCommit({ topbarHidden: { ...draft.topbarHidden, openCode } })}
          />
          <ToggleRow
            title={t("settings.general.topbar.more")}
            hint={t("settings.general.topbar.more.hint")}
            checked={draft.topbarHidden.more}
            onChange={(more) => onCommit({ topbarHidden: { ...draft.topbarHidden, more } })}
          />
        </div>
      ),
    },
    {
      id: "session",
      label: t("settings.general.group.session"),
      content: (
        <div className="nd-settings-card">
          <div className="nd-settings-row">
            <div>
              <h4>{t("settings.general.defaultMode")}</h4>
              <p>{t("settings.general.defaultMode.hint")}</p>
            </div>
            <div className="nd-settings-seg" role="group" aria-label={t("settings.general.defaultMode")}>
              {MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={draft.defaultMode === mode ? "active" : ""}
                  onClick={() => onCommit({ defaultMode: mode })}
                >
                  {t(`mode.${mode}` as MessageKey)}
                </button>
              ))}
            </div>
          </div>
        </div>
      ),
    },
  ];
  return <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.general")} />;
}

function ToggleRow({
  title,
  hint,
  checked,
  onChange,
}: {
  title: string;
  hint: string;
  checked: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <label className="nd-switch">
        <input type="checkbox" checked={checked} aria-label={title} onChange={(e) => onChange(e.target.checked)} />
        <span className="nd-switch-track" />
      </label>
    </div>
  );
}
