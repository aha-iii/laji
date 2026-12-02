import { CURSOR_SKIN_ENABLED, APPROVAL_DOCK_STYLES, type ApprovalDockStyle, type DesktopSettings, type Locale } from "../../shared/settings";
import {
  EDITOR_FONT_SIZES,
  HARNESS_FONT_SIZES,
  MONO_FONTS,
  UI_FONT_SIZES,
  UI_FONTS,
  type EditorFontSizeId,
  type HarnessFontSizeId,
  type MonoFontId,
  type UiFontId,
  type UiFontSizeId,
} from "../../shared/typography";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

const LOCALES: Locale[] = ["zh-CN", "en"];

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
}

export function AppearanceSettings({ draft, onCommit }: Props) {
  const t = useT();
  const tabs: SettingsTab[] = [
    {
      id: "theme",
      label: t("settings.appearance.group.theme"),
      content: (
        <div className="nd-settings-card">
          <div className="nd-settings-row">
            <div>
              <h4>{t("settings.locale")}</h4>
            </div>
            <div className="nd-settings-seg" role="group" aria-label={t("settings.locale")}>
              {LOCALES.map((l) => (
                <button
                  key={l}
                  type="button"
                  className={draft.locale === l ? "active" : ""}
                  onClick={() => onCommit({ locale: l })}
                >
                  {l === "zh-CN" ? "简体中文" : "English"}
                </button>
              ))}
            </div>
          </div>
        </div>
      ),
    },
    {
      id: "fonts",
      label: t("settings.appearance.group.fonts"),
      content: (
        <div className="nd-settings-card">
          <SegRow
            title={t("settings.appearance.uiSize")}
            hint={t("settings.appearance.uiSize.hint")}
            aria={t("settings.appearance.uiSize")}
            wrap
            options={UI_FONT_SIZES.map((s) => ({ id: s.id, label: s.label }))}
            value={draft.uiFontSize}
            onChange={(uiFontSize) => onCommit({ uiFontSize: uiFontSize as UiFontSizeId })}
          />
          <SegRow
            title={t("settings.appearance.harnessSize")}
            hint={t("settings.appearance.harnessSize.hint")}
            aria={t("settings.appearance.harnessSize")}
            wrap
            options={HARNESS_FONT_SIZES.map((s) => ({ id: s.id, label: s.label }))}
            value={draft.harnessFontSize}
            onChange={(harnessFontSize) => onCommit({ harnessFontSize: harnessFontSize as HarnessFontSizeId })}
          />
          <SegRow
            title={t("settings.appearance.timelineMetaSize")}
            hint={t("settings.appearance.timelineMetaSize.hint")}
            aria={t("settings.appearance.timelineMetaSize")}
            wrap
            options={HARNESS_FONT_SIZES.map((s) => ({ id: s.id, label: s.label }))}
            value={draft.timelineMetaFontSize}
            onChange={(timelineMetaFontSize) =>
              onCommit({ timelineMetaFontSize: timelineMetaFontSize as HarnessFontSizeId })
            }
          />
          <SelectRow
            title={t("settings.appearance.uiFont")}
            hint={t("settings.appearance.uiFont.hint")}
            value={draft.uiFont}
            onChange={(uiFont) => onCommit({ uiFont: uiFont as UiFontId })}
            options={UI_FONTS.map((f) => ({
              id: f.id,
              label: t(`settings.appearance.uiFont.${f.id}` as MessageKey),
            }))}
          />
          <SelectRow
            title={t("settings.appearance.monoFont")}
            hint={t("settings.appearance.monoFont.hint")}
            value={draft.monoFont}
            onChange={(monoFont) => onCommit({ monoFont: monoFont as MonoFontId })}
            options={MONO_FONTS.map((f) => ({
              id: f.id,
              label: t(`settings.appearance.monoFont.${f.id}` as MessageKey),
            }))}
          />
          <SegRow
            title={t("settings.appearance.editorSize")}
            hint={t("settings.appearance.editorSize.hint")}
            aria={t("settings.appearance.editorSize")}
            wrap
            options={EDITOR_FONT_SIZES.map((s) => ({ id: s.id, label: s.label }))}
            value={draft.editorFontSize}
            onChange={(editorFontSize) => onCommit({ editorFontSize: editorFontSize as EditorFontSizeId })}
          />
          <SegRow
            title={t("settings.appearance.textWeight")}
            hint={t("settings.appearance.textWeight.hint")}
            aria={t("settings.appearance.textWeight")}
            options={[
              { id: "normal", label: t("appearance.weight.normal") },
              { id: "bold", label: t("appearance.weight.bold") },
            ]}
            value={draft.textWeight}
            onChange={(textWeight) => onCommit({ textWeight: textWeight === "bold" ? "bold" : "normal" })}
          />
          {/* 指针设置暂时关掉（CURSOR_SKIN_ENABLED），与顶栏外观弹层保持一致。 */}
          {CURSOR_SKIN_ENABLED ? (
            <SegRow
              title={t("settings.appearance.cursorSkin")}
              hint={t("settings.appearance.cursorSkin.hint")}
              aria={t("settings.appearance.cursorSkin")}
              options={[
                { id: "system", label: t("appearance.cursor.system") },
                { id: "laji", label: t("appearance.cursor.laji") },
              ]}
              value={draft.cursorSkin}
              onChange={(cursorSkin) => onCommit({ cursorSkin: cursorSkin === "laji" ? "laji" : "system" })}
            />
          ) : null}
        </div>
      ),
    },
    {
      id: "dock",
      label: t("settings.appearance.group.dock"),
      content: (
        <div className="nd-settings-card">
          <SegRow
            title={t("settings.appearance.dockStyle")}
            hint={t("settings.appearance.dockStyle.hint")}
            aria={t("settings.appearance.dockStyle")}
            wrap
            options={[
              { id: "stack", label: t("settings.appearance.dockStyle.stack") },
              { id: "glass", label: t("settings.appearance.dockStyle.glass") },
              { id: "single", label: t("settings.appearance.dockStyle.single") },
            ]}
            value={draft.approvalDockStyle}
            onChange={(id) =>
              onCommit({
                approvalDockStyle: APPROVAL_DOCK_STYLES.includes(id as ApprovalDockStyle)
                  ? (id as ApprovalDockStyle)
                  : "stack",
              })
            }
          />
        </div>
      ),
    },
  ];
  return <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.appearance")} />;
}

function SegRow({
  title,
  hint,
  aria,
  options,
  value,
  onChange,
  wrap = false,
}: {
  title: string;
  hint: string;
  aria: string;
  options: { id: string; label: string }[];
  value: string;
  onChange(id: string): void;
  wrap?: boolean;
}) {
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <div className={`nd-settings-seg${wrap ? " nd-settings-seg--wrap" : ""}`} role="group" aria-label={aria}>
        {options.map((o) => (
          <button key={o.id} type="button" className={value === o.id ? "active" : ""} onClick={() => onChange(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function SelectRow({
  title,
  hint,
  value,
  onChange,
  options,
}: {
  title: string;
  hint: string;
  value: string;
  onChange(id: string): void;
  options: { id: string; label: string }[];
}) {
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <select className="nd-settings-select" value={value} aria-label={title} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}
