import type { AfterglowSettings, DesktopSettings } from "../../shared/settings";
import { AFTERGLOW_SCENES, DEFAULT_AFTERGLOW } from "../../shared/settings";
import { useT } from "../i18n";
import { AfterglowScene } from "./AfterglowScene";

export function AfterglowControls({ value, wallpaper, onCommit, compact = false }: {
  value: AfterglowSettings;
  wallpaper: string;
  onCommit(patch: Partial<DesktopSettings>): void;
  compact?: boolean;
}) {
  const t = useT();
  const update = (patch: Partial<AfterglowSettings>) => onCommit({ afterglow: { ...value, ...patch } });
  return (
    <section className={compact ? "nd-afterglow-controls compact" : "nd-settings-group nd-afterglow-controls"}>
      {!compact ? <div className="nd-settings-group-head"><h3>{t("settings.afterglow.title")}</h3></div> : null}
      <fieldset className="nd-afterglow-scenes">
        <legend>{t("settings.afterglow.scene")}</legend>
        <div className="nd-afterglow-scene-grid">
          {AFTERGLOW_SCENES.map((scene) => (
            <button key={scene} type="button"
              aria-pressed={!wallpaper && value.scene === scene}
              onClick={() => onCommit({ afterglow: { ...value, scene }, workbenchWallpaper: "" })}>
              <span className="nd-afterglow-scene-tile" aria-hidden="true">
                <AfterglowScene scene={scene} />
              </span>
              {t(`settings.afterglow.scene.${scene}`)}
            </button>
          ))}
        </div>
      </fieldset>
      <div className="nd-settings-card nd-afterglow-adjustments">
        {([
          ["glass", "settings.afterglow.glass", [0, 25, 45, 60, 80, 100], "%"],
          ["tint", "settings.afterglow.tint", [0, 25, 45, 65, 85, 100], "%"],
          ["blur", "settings.afterglow.blur", [0, 4, 8, 12, 18, 24], "px"],
        ] as const).map(([key, label, options, unit]) => (
          <label className="nd-settings-row" key={key}>
            <span>{t(label)}</span>
            <select className="nd-settings-select" value={value[key]} onChange={(e) => update({ [key]: Number(e.target.value) })}>
              {[...new Set<number>([...options, value[key]])].sort((a, b) => a - b).map((n) => (
                <option key={n} value={n}>{n}{unit}</option>
              ))}
            </select>
          </label>
        ))}
        {([
          ["motion", "settings.afterglow.motion"],
          ["dock", "settings.afterglow.dock"],
        ] as const).map(([key, label]) => (
          <label className="nd-settings-row" key={key}>
            <span>{t(label)}</span>
            <input type="checkbox" checked={value[key]} onChange={(e) => update({ [key]: e.target.checked })} />
          </label>
        ))}
        <div className="nd-settings-row">
          <button type="button" className="nd-settings-select" onClick={() => onCommit({ afterglow: DEFAULT_AFTERGLOW })}>
            {t("settings.afterglow.reset")}
          </button>
        </div>
      </div>
    </section>
  );
}
