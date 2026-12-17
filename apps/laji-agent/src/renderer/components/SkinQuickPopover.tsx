// 顶栏「皮肤」快切弹层：固定在窗口右上（窗口控制 overlay 左侧）、chrome 下方弹出。
// 皮肤卡/配色复用 SkinSettings 的数据源与缩略图；选卡走 saveAppearance 同一条
// `settings:set` 链路，App.tsx 挂 `data-workbench-skin` 全壳立即切换。

import { useEffect, useMemo, useRef, useState } from "react";

import { THEMES, WALLPAPER_ROTATE_MIN, WORKBENCH_SKINS, skinOwnerPlugin, type DesktopSettings, type ThemePreference } from "../../shared/settings";
import { SKIN_PACKAGES } from "@laji/ui/skins";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { accentLabel } from "../skin-accent-label";
import type { SkinPackCard } from "../../shared/skin-pack";
import { useSkinPacks } from "../skin-packs-client";
import { invoke } from "../bridge";
import { afterglowAccent, afterglowSwatch, DefaultPreviewImg, GlassThumb, PackTile, TerminalThumb } from "./SkinSettings";
import { SkinBgPicker } from "./SkinBgPicker";
import { AfterglowControls } from "./AfterglowControls";

interface Props {
  settings: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  onOpenSettings(): void;
  onClose(): void;
}

export function SkinQuickPopover({ settings, onCommit, onOpenSettings, onClose }: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const afterglow = settings.workbenchSkin === "afterglow";
  const [showEffects, setShowEffects] = useState(afterglow);
  const effectsVisible = afterglow && showEffects;
  // 皮肤包（userData/skins/，zip 安装的 CSS 换肤）与内置皮肤并列可选；删除去设置页。
  const { packs } = useSkinPacks();
  // 插件提供的皮肤只在插件装有时出现（未问到前先不列，避免闪一下又消失）。
  const [pluginIds, setPluginIds] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    let alive = true;
    invoke("plugins:list", {}).then(
      (list) => {
        if (alive) setPluginIds(new Set(list.plugins.map((p) => p.id)));
      },
      () => {
        if (alive) setPluginIds(new Set());
      },
    );
    return () => {
      alive = false;
    };
  }, []);
  const builtinSkins = useMemo(
    () =>
      WORKBENCH_SKINS.filter((sk) => {
        const owner = skinOwnerPlugin(sk.id);
        return owner === undefined || (pluginIds !== null && pluginIds.has(owner));
      }),
    [pluginIds],
  );
  const selectedPack = packs.find((p: SkinPackCard) => p.id === settings.workbenchSkin);
  const accents: readonly string[] = selectedPack
    ? selectedPack.accents
    : (SKIN_PACKAGES.find((p: { id: string; accents: readonly string[] }) => p.id === settings.workbenchSkin)?.accents ?? []);

  /**
   * 切皮肤连配色一起切（变体名各皮肤私有，残留旧值会让 UI 无选中态、CSS 无对应变体）；
   * 目标皮肤变体表里有当前值就保留，否则回落第一项。default 无变体表，保留现值。
   */
  const pickSkin = (id: string, packAccents?: readonly string[]) => {
    const choices = packAccents ?? SKIN_PACKAGES.find((p: { id: string; accents: readonly string[] }) => p.id === id)?.accents ?? [];
    const accent =
      choices.length > 0
        ? choices.includes(settings.workbenchSkinAccent)
          ? settings.workbenchSkinAccent
          : choices[0]
        : settings.workbenchSkinAccent;
    setShowEffects(id === "afterglow");
    onCommit({ workbenchSkin: id, workbenchSkinAccent: accent });
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      // 点 chrome 上的皮肤按钮不关：按钮自己负责 toggle，避免「先关再开」闪烁。
      if ((e.target as HTMLElement).closest?.(".nd-chrome-skin")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  return (
    <div className={`nd-skinpop${afterglow ? " nd-afterglow-pop" : ""}`} ref={rootRef} role="dialog" aria-label={t("skin.popover.title")}>
      <h4>{t(effectsVisible ? "settings.afterglow.title" : "skin.popover.title")}</h4>
      {afterglow ? (
        <div className="nd-skinpop-theme nd-afterglow-pop-tabs" role="group" aria-label={t("skin.popover.title")}>
          <button type="button" className={!effectsVisible ? "active" : ""} aria-pressed={!effectsVisible} onClick={() => setShowEffects(false)}>
            {t("settings.nav.skin")}
          </button>
          <button type="button" className={effectsVisible ? "active" : ""} aria-pressed={effectsVisible} onClick={() => setShowEffects(true)}>
            {t("settings.afterglow.effects")}
          </button>
        </div>
      ) : null}
      {!effectsVisible ? <div className="grid">
        {builtinSkins.map((sk) => (
          <button
            key={sk.id}
            type="button"
            className={`nd-skin-card ${settings.workbenchSkin === sk.id ? "selected" : ""}`}
            disabled={sk.pending}
            onClick={() => pickSkin(sk.id)}
          >
            <span className="nd-skin-thumb">
              {sk.id === "terminal" ? (
                <TerminalThumb accent={settings.workbenchSkinAccent} />
              ) : sk.id === "glass" ? (
                <GlassThumb accent={settings.workbenchSkinAccent} />
              ) : sk.id === "afterglow" ? (
                <GlassThumb accent={afterglowAccent(settings.workbenchSkinAccent)} />
              ) : (
                <DefaultPreviewImg className="nd-skin-thumb-img" />
              )}
              <span className="nd-skin-check" aria-hidden>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 12.5l5 5L20 6.5" />
                </svg>
              </span>
            </span>
            <span className="nd-skin-name">{t(`settings.workbenchSkin.${sk.id}` as MessageKey)}</span>
          </button>
        ))}
        {/* 自带包（随安装包装下的）排在内置皮肤后面、自装包前面：卡面一致，无删除键。 */}
        {[...packs]
          .sort((a, b) => Number(Boolean(b.bundled)) - Number(Boolean(a.bundled)))
          .map((p) => (
            <PackTile
              key={p.id}
              pack={p}
              selected={settings.workbenchSkin === p.id}
              onPick={() => pickSkin(p.id, p.accents)}
            />
          ))}
      </div> : null}
      {/* 配色行跟随当前皮肤声明的 accents：内置走组件包注册表，皮肤包走 skin.json。 */}
      {accents.length > 0 ? (
        <div className="accents" role="group" aria-label={t("settings.skin.accent")}>
          <span className="lab">{t("settings.skin.accent")}</span>
          {accents.map((a: string) => (
            <button
              key={a}
              type="button"
              className={`nd-skin-accent ${settings.workbenchSkinAccent === a ? "selected" : ""}`}
              data-accent={a}
              style={
                settings.workbenchSkin === "afterglow" ? afterglowSwatch(a) : selectedPack?.accentColors?.[a]
                  ? ({
                      "--sw-bg": selectedPack.accentColors[a]!.bg,
                      "--sw-fg": selectedPack.accentColors[a]!.fg,
                      "--sw-accent": selectedPack.accentColors[a]!.accent,
                    } as React.CSSProperties)
                  : undefined
              }
              aria-label={accentLabel(a, selectedPack, t)}
              title={accentLabel(a, selectedPack, t)}
              onClick={() => onCommit({ workbenchSkinAccent: a })}
            >
              <span className="nd-skin-swatch" aria-hidden>
                <i className="sw-title" />
                <i className="sw-line" />
                <i className="sw-line short" />
                <i className="sw-bar" />
              </span>
              <span className="nd-skin-accent-name">
                {accentLabel(a, selectedPack, t)}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {effectsVisible ? (
        <AfterglowControls value={settings.afterglow} wallpaper={settings.workbenchWallpaper} onCommit={onCommit} compact />
      ) : null}
      {/* 背景图行：包背景 + 自己上传的壁纸同一行；紧凑单行形态。 */}
      <SkinBgPicker
        compact
        pack={selectedPack}
        chosen={selectedPack ? settings.workbenchSkinBg[selectedPack.id] : undefined}
        chosenWallpaper={settings.workbenchWallpaper}
        onPick={(f, source) =>
          source === "pack"
            ? onCommit({
                ...(selectedPack
                  ? { workbenchSkinBg: { ...settings.workbenchSkinBg, [selectedPack.id]: f } }
                  : {}),
                workbenchWallpaper: "",
              })
            : onCommit({ workbenchWallpaper: f })
        }
      />
      {/* 背景轮换：独立一行，不从属于「背景图」那一排格子；与设置页同构。 */}
      <div className="accents nd-skinpop-rotate">
        <span className="lab">{t("settings.skin.wallpaperRotateShort")}</span>
        <select
          className="nd-skinpop-select"
          value={settings.workbenchWallpaperRotateMin}
          title={t("settings.skin.wallpaperRotateHint")}
          aria-label={t("settings.skin.wallpaperRotate")}
          onChange={(e) => onCommit({ workbenchWallpaperRotateMin: Number(e.target.value) })}
        >
          {WALLPAPER_ROTATE_MIN.map((m) => (
            <option key={m} value={m}>
              {m === 0
                ? t("settings.skin.wallpaperRotateOff")
                : t(`settings.skin.wallpaperRotate.${m}` as MessageKey)}
            </option>
          ))}
        </select>
      </div>
      {/* 亮色/暗色只跟 default 皮肤走：非 default 皮肤固定配色，不显示主题切换。 */}
      {settings.workbenchSkin === "default" ? (
        <div className="accents" role="group" aria-label={t("settings.theme")}>
          <span className="lab">{t("settings.theme")}</span>
          <div className="nd-skinpop-theme" role="group" aria-label={t("settings.theme")}>
            {THEMES.map((th) => (
              <button
                key={th}
                type="button"
                className={settings.theme === th ? "active" : ""}
                onClick={() => onCommit({ theme: th as ThemePreference })}
              >
                {t(`settings.theme.${th}` as MessageKey)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <button type="button" className="more" onClick={onOpenSettings}>
        {t("skin.popover.more")}
      </button>
    </div>
  );
}
