// Settings page: one block per section, kept in the same order as the settings navigation
// (see SettingsShell.tsx). The API key is write-only from here: the renderer never receives the
// stored value.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { DesktopSettings } from "../../shared/settings";
import type { RunListEntry } from "../../shared/run-list";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import type { SettingsSection } from "./SettingsShell";
import { GeneralSettings } from "./GeneralSettings";
import { MemorySettings } from "./MemorySettings";
import { ModelSection } from "./ModelSection";
import { RuntimeSettings } from "./RuntimeSettings";
import { UserRulesSettings } from "./UserRulesSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { ConversationSettings } from "./ConversationSettings";
import { PlanUsageSettings } from "./PlanUsageSettings";
import { SecuritySettings } from "./SecuritySettings";
import { ComputerUseSettings } from "./ComputerUseSettings";
import { SkinSettings } from "./SkinSettings";
import { ArchivedChatsSettings } from "./ArchivedChatsSettings";

/** 设置里需要会话数据的页（目前只有「已归档的聊天」）：由 App 壳层注入，未接线时该页为空。 */
export interface SettingsArchiveData {
  runs: readonly RunListEntry[];
  archivedTaskIdsByPath?: Readonly<Record<string, readonly string[]>>;
  onUnarchive(run: RunListEntry): void | Promise<void>;
  onDismiss(run: RunListEntry): void;
  onOpen(run: RunListEntry): void;
}

interface Props {
  settings: DesktopSettings;
  /** False until main process settings are loaded (avoids saving DEFAULT_SETTINGS over disk). */
  settingsReady?: boolean;
  onSave(settings: DesktopSettings): void;
  onClose(): void;
  onNotify(level: "info" | "error", message: string): void;
  /** When set, only this section is shown (Cursor-style settings shell). */
  section?: SettingsSection;
  /** Hide the top back/save bar; shell provides navigation. */
  embedded?: boolean;
  /** 归档会话页的数据与动作（见 `SettingsArchiveData`）。 */
  archive?: SettingsArchiveData;
}

export function SettingsView({
  settings,
  settingsReady = true,
  onSave,
  onClose,
  onNotify,
  section,
  embedded = false,
  archive,
}: Props) {
  const t = useT();
  const [draft, setDraft] = useState<DesktopSettings>(settings);
  const show = (s: SettingsSection) => section === undefined || section === s;

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const patch = (p: Partial<DesktopSettings>) => {
    setDraft((d) => ({ ...d, ...p }));
  };

  const mergedSettings = (override?: Partial<DesktopSettings>): DesktopSettings => ({
    ...settings,
    ...draft,
    ...override,
  });

  const save = (override?: Partial<DesktopSettings>) => {
    if (!settingsReady) {
      onNotify("error", t("settings.notReady"));
      return;
    }
    onSave(mergedSettings(override));
  };

  /** Appearance and general fields apply immediately. Runtime waits for Save so a stepper click does not restart the engine. */
  const saveAppearance = (nextPatch: Partial<DesktopSettings>) => {
    if (!settingsReady) {
      onNotify("error", t("settings.notReady"));
      return;
    }
    const next = mergedSettings(nextPatch);
    setDraft(next);
    onSave(next);
  };

  return (
    <div className={`nd-settings ${embedded ? "embedded" : ""}`}>
      <div className="nd-settings-inner">
        {!embedded && (
          <div className="nd-inline">
            <button type="button" className="nd-auto-btn" onClick={onClose}>
              <Icon name="chevron" size={11} className="chev" /> {t("settings.back")}
            </button>
            <h2>{t("settings.title")}</h2>
            <span className="spacer" style={{ flex: 1 }} />
            <button
              type="button"
              className="nd-auto-btn primary"
              disabled={!settingsReady}
              onClick={() => save()}
            >
              {t("settings.save")}
            </button>
          </div>
        )}
        {embedded && (
          <div className="nd-settings-panel-head">
            <h2>{t(`settings.nav.${section ?? "general"}` as MessageKey)}</h2>
            <div className="nd-settings-panel-actions">
              {section === "model" ? <span id="nd-settings-model-toolbar" /> : null}
              {/* 「已归档」页没有任何可保存的设置项，保存按钮不出现。 */}
              {section === "archived" ? null : (
                <button
                  type="button"
                  className="nd-auto-btn primary"
                  disabled={!settingsReady}
                  onClick={() => save()}
                >
                  {t("settings.save")}
                </button>
              )}
            </div>
          </div>
        )}

        {show("general") && <GeneralSettings draft={draft} onCommit={saveAppearance} />}

        {show("appearance") && <AppearanceSettings draft={draft} onCommit={saveAppearance} />}

        {show("skin") && (
          <SkinSettings draft={draft} onCommit={saveAppearance} onNotify={onNotify} />
        )}

        {show("model") && (
          <ModelSection embedded={embedded} draft={draft} onPatch={patch} onSave={save} onNotify={onNotify} />
        )}

        {show("conversation") && <ConversationSettings draft={draft} onCommit={saveAppearance} />}

        {show("userRules") && <UserRulesSettings onNotify={onNotify} />}

        {show("memory") && <MemorySettings onNotify={onNotify} />}

        {show("archived") && archive ? (
          <ArchivedChatsSettings
            runs={archive.runs}
            archivedTaskIdsByPath={archive.archivedTaskIdsByPath}
            onUnarchive={archive.onUnarchive}
            onDismiss={archive.onDismiss}
            onOpen={archive.onOpen}
          />
        ) : null}

        {show("security") && <SecuritySettings draft={draft} onCommit={saveAppearance} onNotify={onNotify} />}

        {show("computerUse") && <ComputerUseSettings draft={draft} onCommit={saveAppearance} onNotify={onNotify} />}

        {show("runtime") && <RuntimeSettings draft={draft} onPatch={patch} />}

        {show("plan") && <PlanUsageSettings draft={draft} onCommit={saveAppearance} onNotify={onNotify} />}

      </div>
    </div>
  );
}
