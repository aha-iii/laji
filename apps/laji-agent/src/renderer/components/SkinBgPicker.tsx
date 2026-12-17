// 背景图一行：皮肤包声明的背景（包根目录图片）+ 用户自己上传的壁纸（userData/skin-wallpapers/）。
//
// 两者并排在同一行，但来源互斥：选包背景会顺手清掉自定义壁纸，选壁纸则压过包背景，
// 所以任何时刻只有一个格子是选中态。选中值分别写 `workbenchSkinBg[pack.id]` 与
// `workbenchWallpaper`；App.tsx 把生效的那张注入 `--laji-skin-wallpaper`。
//
// 包没声明 backgrounds（内置皮肤）时，这一行只剩上传格 —— 上传能力不该被皮肤档住。

import { useEffect, useState } from "react";

import { VIDEO_WALLPAPER_EXT } from "../../shared/settings";
import type { SkinPackCard, SkinWallpaperDto } from "../../shared/skin-pack";
import { useT } from "../i18n";
import { deleteWallpaper, listWallpapers, loadSkinBackground, loadWallpaper, uploadWallpapers } from "../skin-packs-client";

/** 这一格来自哪里：包背景 / 自己上传的壁纸。 */
export type SkinBgSource = "pack" | "user";

/** 有效背景文件名："" = 无背景；undefined / 死值回落包第一张。与 App.tsx 注入逻辑同源。 */
export function skinBgEffective(pack: Pick<SkinPackCard, "backgrounds">, chosen: string | undefined): string {
  if (chosen === "") return "";
  if (chosen !== undefined && pack.backgrounds.includes(chosen)) return chosen;
  return pack.backgrounds[0] ?? "";
}

export function SkinBgPicker({ pack, chosen, chosenWallpaper, onPick, compact = false }: {
  /** 当前选中的皮肤包；undefined = 内置皮肤，没有包背景可选。 */
  pack: SkinPackCard | undefined;
  /** 当前皮肤存的背景选择（workbenchSkinBg[pack.id]）。 */
  chosen: string | undefined;
  /** 用户壁纸选中值（workbenchWallpaper）；"" = 用包背景。 */
  chosenWallpaper: string;
  onPick(file: string, source: SkinBgSource): void;
  /** compact = 顶栏快切弹层的紧凑形态（格子不带文件名）。 */
  compact?: boolean;
}) {
  const t = useT();
  const backgrounds = pack?.backgrounds ?? [];
  const [thumbs, setThumbs] = useState<Record<string, string | null>>({});
  const [walls, setWalls] = useState<SkinWallpaperDto[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (pack === undefined) return;
    let alive = true;
    for (const f of backgrounds) {
      void loadSkinBackground(pack.id, f, pack.rev).then((u) => {
        if (alive) setThumbs((prev) => ({ ...prev, [f]: u }));
      });
    }
    return () => {
      alive = false;
    };
  }, [pack, backgrounds]);

  useEffect(() => {
    let alive = true;
    void listWallpapers().then((list) => {
      if (alive) setWalls(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 缩略图逐个补：已在 thumbs 里的（含 null 失败值）不重复拉。
  useEffect(() => {
    let alive = true;
    for (const w of walls) {
      if (VIDEO_WALLPAPER_EXT.test(w.file) || thumbs[w.file] !== undefined) continue;
      void loadWallpaper(w.file).then((u) => {
        if (alive) setThumbs((prev) => ({ ...prev, [w.file]: u }));
      });
    }
    return () => {
      alive = false;
    };
  }, [walls, thumbs]);

  const upload = async () => {
    setBusy(true);
    try {
      const imported = await uploadWallpapers();
      if (imported === null) return;
      setWalls(await listWallpapers());
      // 刚传完直接切到第一张新图，省掉「还要再点一次」。
      const first = imported[0];
      if (first !== undefined) onPick(first, "user");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (file: string) => {
    setWalls(await deleteWallpaper(file));
    setThumbs((prev) => {
      const next = { ...prev };
      delete next[file];
      return next;
    });
    // 删掉的正是当前壁纸 → 清掉选择，回落到包背景，别停在一个指向已删文件的状态。
    if (file === chosenWallpaper) onPick("", "user");
  };

  const effective = pack === undefined ? "" : skinBgEffective(pack, chosen);
  const usingPack = chosenWallpaper === "";
  const wrapClass = compact ? "nd-skinpop-bgs accents" : "nd-skin-bgs";

  return (
    <div className={compact ? "" : "nd-wall-block"}>
      <div className={wrapClass} role="group" aria-label={t("settings.skin.bg")}>
        {/* 设置页已有「背景图」卡片标题，内层不再重复一遍；弹层没有标题才留 .lab */}
        {compact ? <span className="lab">{t("settings.skin.bg")}</span> : null}
        <button
          type="button"
          className={`nd-skin-bg ${usingPack && effective === "" ? "selected" : ""}`}
          title={t("settings.skin.bgNone")}
          aria-label={t("settings.skin.bgNone")}
          onClick={() => onPick("", "pack")}
        >
          <span className="nd-skin-bg-thumb is-none" aria-hidden>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 20L20 4" />
            </svg>
          </span>
          {!compact ? <span className="nd-skin-bg-name">{t("settings.skin.bgNone")}</span> : null}
        </button>
        {backgrounds.map((f) => (
          <button
            key={f}
            type="button"
            className={`nd-skin-bg ${usingPack && effective === f ? "selected" : ""}`}
            title={f.replace(/\.[a-z0-9]+$/i, "")}
            onClick={() => onPick(f, "pack")}
          >
            <span className="nd-skin-bg-thumb">
              {thumbs[f] ? (
                <img src={thumbs[f] ?? undefined} alt="" draggable={false} />
              ) : (
                <span className="nd-skin-bg-loading" aria-hidden />
              )}
              <span className="nd-skin-bg-check" aria-hidden>
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 12.5l5 5L20 6.5" />
                </svg>
              </span>
            </span>
            {!compact ? <span className="nd-skin-bg-name">{f.replace(/\.[a-z0-9]+$/i, "")}</span> : null}
          </button>
        ))}
        {/* 自己上传的壁纸紧跟在包背景后面，同一行、同一套样式。 */}
        {walls.map((w) => (
          <span key={w.file} className="nd-wall-cell">
            <button
              type="button"
              className={`nd-skin-bg ${chosenWallpaper === w.file ? "selected" : ""}`}
              title={`${w.file} · ${formatSize(w.size)}`}
              onClick={() => onPick(w.file, "user")}
            >
              <span className="nd-skin-bg-thumb">
                {VIDEO_WALLPAPER_EXT.test(w.file) ? (
                  <span className="nd-wall-video-badge">{t("settings.skin.videoWallpaper")}</span>
                ) : thumbs[w.file] ? (
                  <img src={thumbs[w.file] ?? undefined} alt="" draggable={false} />
                ) : (
                  <span className="nd-skin-bg-loading" aria-hidden />
                )}
                <span className="nd-skin-bg-check" aria-hidden>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 12.5l5 5L20 6.5" />
                  </svg>
                </span>
              </span>
              {!compact ? <span className="nd-skin-bg-name">{w.file.replace(/\.[a-z0-9]+$/i, "")}</span> : null}
            </button>
            <button
              type="button"
              className="nd-wall-del"
              title={t("settings.skin.wallpaperDelete")}
              aria-label={t("settings.skin.wallpaperDelete")}
              onClick={() => void remove(w.file)}
            >
              <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </span>
        ))}
        <button
          type="button"
          className="nd-skin-bg nd-wall-add"
          title={t("settings.skin.wallpaperUpload")}
          aria-label={t("settings.skin.wallpaperUpload")}
          disabled={busy}
          onClick={() => void upload()}
        >
          <span className="nd-skin-bg-thumb is-none" aria-hidden>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </span>
          {!compact ? <span className="nd-skin-bg-name">{t("settings.skin.wallpaperUpload")}</span> : null}
        </button>
      </div>
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}
