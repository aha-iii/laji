// 皮肤设置页（QQ NT 外观式）：顶部实时预览 + 皮肤卡网格 + 自定义皮肤入口。
//
// 预览是两套整壳快照（default 跟随当前主题语义变量；terminal 用 terminal.css
// 的固定磷光配色），与真实换肤共用同一视觉语言：选卡即 `saveAppearance`
// 立即生效，App.tsx 挂 `data-workbench-skin` 全壳切换。

import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import type { CSSProperties } from "react";

import { THEMES, WALLPAPER_ROTATE_MIN, WORKBENCH_SKINS, skinOwnerPlugin, type DesktopSettings, type ThemePreference, type WorkbenchSkin } from "../../shared/settings";

/** 设置页里的「定时切换」区块开关（目前关掉）：平时在顶栏皮肤快切弹层的下拉里调档位。 */
const ROTATE_SECTION_IN_SETTINGS = false;
import type { SkinPackCard } from "../../shared/skin-pack";
import { SKIN_PACKAGES } from "@laji/ui/skins";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { invoke } from "../bridge";
import { accentLabel } from "../skin-accent-label";
import { AfterglowControls } from "./AfterglowControls";
import { useSkinPacks, useSkinPreview } from "../skin-packs-client";
import { droppedFilePath } from "../paste-attach";
import { SkinBgPicker } from "./SkinBgPicker";
import previewDefaultLight from "../assets/preview-default-light.png";
import previewDefaultDark from "../assets/preview-default-dark.png";
import previewWhalePond from "../assets/preview-whale-pond.png";

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string): void;
}

/** 皮肤包字节上限：与主进程 `skins:install` 的 base64 校验对齐（≈17MB 原始 zip）。 */
const SKIN_PACK_MAX_BYTES = 16 * 1024 * 1024;

function isZipName(name: string): boolean {
  return /\.zip$/i.test(name.trim());
}

/** 拖入 / 粘贴的文件只有字节，转 base64 交给主进程写临时 zip（与 `paste-attach` 同一做法）。 */
function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunk) out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(out);
}

export function SkinSettings({ draft, onCommit, onNotify }: Props) {
  const t = useT();
  const { packs, refresh } = useSkinPacks({ fresh: true });
  const [busy, setBusy] = useState(false);
  // 网格分页：全部 / 系统（内置 default+terminal）/ 自定义（皮肤包）。
  const [tab, setTab] = useState<"all" | "builtin" | "custom">("all");
  // 插件提供的皮肤随插件存在：装插件才有卡（null = 还没问到，先按未装隐藏）。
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

  // 选中的是插件皮肤而插件已不在（刚卸载）：立刻回落 default，不留在死皮肤上。
  useEffect(() => {
    if (pluginIds === null) return;
    const owner = skinOwnerPlugin(draft.workbenchSkin);
    if (owner !== undefined && !pluginIds.has(owner)) onCommit({ workbenchSkin: "default" });
  }, [pluginIds, draft.workbenchSkin, onCommit]);
  // 配色变体按当前皮肤动态取：内置皮肤走组件包注册表，皮肤包走 skin.json 的 accents。
  const selectedPack = packs.find((p: SkinPackCard) => p.id === draft.workbenchSkin);
  const skinAccents: readonly string[] = selectedPack
    ? selectedPack.accents
    : (SKIN_PACKAGES.find((p: { id: string; accents: readonly string[] }) => p.id === draft.workbenchSkin)?.accents ?? []);
  // 选中皮肤包声明的预览图：卡片缩略图与顶部大预览共用。
  // 大预览进一步按「当前选中背景」取 previewByBackground 映射图（未选 = 包缺省背景，"" = 显式无背景）。
  const bgKey = selectedPack ? (draft.workbenchSkinBg[selectedPack.id] ?? selectedPack.defaultBackground ?? "") : "";
  const bgPreviewFile = selectedPack?.previewByBackground?.[bgKey];
  const selectedPreview = useSkinPreview(
    selectedPack?.id,
    selectedPack?.rev ?? 0,
    selectedPack !== undefined,
    bgPreviewFile ?? selectedPack?.preview,
  );

  /**
   * 切皮肤必须连配色一起切：变体名是各皮肤私有的（terminal 的 lajiDark 在
   * tianjige 下是死值，UI 无选中态）。目标皮肤变体表里有当前值就保留，
   * 否则回落该皮肤第一项。default 无变体表，保留现值。
   */
  const pickSkin = (id: WorkbenchSkin, packAccents?: readonly string[]) => {
    const choices = packAccents ?? SKIN_PACKAGES.find((p: { id: string; accents: readonly string[] }) => p.id === id)?.accents ?? [];
    const accent =
      choices.length > 0
        ? choices.includes(draft.workbenchSkinAccent)
          ? draft.workbenchSkinAccent
          : choices[0]
        : draft.workbenchSkinAccent;
    onCommit({ workbenchSkin: id, workbenchSkinAccent: accent });
  };

  /** 上传安装：选 zip → 主进程解压校验 → 替换 `userData/skins/<id>/`。 */
  async function handleInstall() {
    if (busy) return;
    setBusy(true);
    try {
      const picked = await invoke("skins:pickInstall", {});
      if (picked === null) return;
      const res = await invoke("skins:install", { sourcePath: picked });
      if (res.ok) {
        refresh();
        onNotify("info", t("settings.skin.installOk", { name: res.name }));
      } else {
        onNotify("error", `${t("settings.skin.installFail")}${res.error}`);
      }
    } catch (e) {
      onNotify("error", `${t("settings.skin.installFail")}${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  /**
   * 拖入 / 粘贴安装：能把文件换回真实路径就交给主进程直读（不受大小限制）；
   * 剪贴板里的「文件」常常只有虚拟路径，这时把字节传给主进程写临时 zip 再装。
   */
  const installFrom = useCallback(
    async (src: { path?: string; file?: File; name: string }) => {
      if (busy) return;
      if (!isZipName(src.name)) {
        onNotify("error", t("settings.skin.installNotZip", { name: src.name }));
        return;
      }
      setBusy(true);
      try {
        const res = src.path
          ? await invoke("skins:install", { sourcePath: src.path })
          : await (async () => {
              const file = src.file;
              if (file === undefined || file.size === 0) throw new Error(t("settings.skin.installEmpty"));
              if (file.size > SKIN_PACK_MAX_BYTES) throw new Error(t("settings.skin.installTooBig"));
              const bytes = new Uint8Array(await file.arrayBuffer());
              return invoke("skins:install", { name: src.name, dataBase64: bytesToBase64(bytes) });
            })();
        if (res.ok) {
          refresh();
          onNotify("info", t("settings.skin.installOk", { name: res.name }));
        } else {
          onNotify("error", `${t("settings.skin.installFail")}${res.error}`);
        }
      } catch (e) {
        onNotify("error", `${t("settings.skin.installFail")}${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setBusy(false);
      }
    },
    [busy, onNotify, refresh, t],
  );

  // 拖拽 / 粘贴监听挂在 window 上：只要还停在设置页，丢在哪一格都能装，
  // 同时把默认行为拦下来 —— 不拦的话 Electron 会把 zip 当成导航目标，整页跳去 file://。
  const [dragging, setDragging] = useState(false);
  const installRef = useRef(installFrom);
  useEffect(() => {
    installRef.current = installFrom;
  }, [installFrom]);
  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
      // relatedTarget 为 null = 真的离开了窗口；在子元素间移动不算。
      if (e.relatedTarget === null) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      const file = e.dataTransfer?.files?.[0];
      if (file === undefined) return;
      e.preventDefault();
      setDragging(false);
      void installRef.current({ path: droppedFilePath(file) || undefined, file, name: file.name });
    };
    const onPaste = (e: ClipboardEvent) => {
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => isZipName(f.name));
      if (file === undefined) return;
      e.preventDefault();
      void installRef.current({ path: droppedFilePath(file) || undefined, file, name: file.name });
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  async function handleDelete(card: SkinPackCard) {
    try {
      await invoke("skins:delete", { id: card.id });
      refresh();
      // 删的是当前皮肤：显式回 default（主进程 normalize 也会兜底，这里避免设置页停留死值）。
      if (draft.workbenchSkin === card.id) onCommit({ workbenchSkin: "default" });
      onNotify("info", t("settings.skin.packDeleted", { name: card.name }));
    } catch (e) {
      onNotify("error", `${t("settings.skin.installFail")}${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 自带包（随安装包装下的 glass 等）与自装包分开：前者跟内置皮肤同组、不可卸载，
  // 后者才是「自定义」页签里的东西。
  const bundledPacks = packs.filter((p: SkinPackCard) => p.bundled);
  const customPacks = packs.filter((p: SkinPackCard) => !p.bundled);

  return (
    <>
      <section className="nd-settings-group">
        <div className="nd-skin-stage">
          <SkinPreview skin={draft.workbenchSkin} accent={draft.workbenchSkinAccent} packPreview={selectedPreview} />
        </div>
      </section>

      <section className="nd-settings-group">
        <div className="nd-settings-group-head">
          <div className="nd-segmented nd-skin-segment" role="tablist" aria-label={t("settings.skin.grid")}>
            {([
              ["all", "settings.skin.tabAll"],
              ["builtin", "settings.skin.tabBuiltin"],
              ["custom", "settings.skin.tabCustom"],
            ] as const).map(([k, key]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                className={tab === k ? "active" : ""}
                onClick={() => setTab(k)}
              >
                {t(key as MessageKey)}
                {k === "custom" && customPacks.length > 0 ? <span className="nd-skin-tab-count">{customPacks.length}</span> : null}
              </button>
            ))}
          </div>
        </div>
        <div className="nd-skin-grid">
          {tab !== "custom"
            ? builtinSkins.map((sk) => (
                <SkinCardBuiltin key={sk.id} id={sk.id} selected={draft.workbenchSkin === sk.id} pending={sk.pending} accent={draft.workbenchSkinAccent} onPick={() => pickSkin(sk.id)} />
              ))
            : null}
          {/* 自带包跟在后面：同一个网格、同一套卡面，不开「上传 zip」这条路也能切。 */}
          {tab !== "custom"
            ? bundledPacks.map((p) => (
                <PackTile key={p.id} pack={p} selected={draft.workbenchSkin === p.id} onPick={() => pickSkin(p.id, p.accents)} />
              ))
            : null}
          {tab !== "builtin"
            ? customPacks.map((p) => (
                <PackTile key={p.id} pack={p} selected={draft.workbenchSkin === p.id} onPick={() => pickSkin(p.id, p.accents)} onDelete={() => void handleDelete(p)} />
              ))
            : null}
        </div>
        {tab === "custom" && customPacks.length === 0 ? <p className="nd-skin-empty">{t("settings.skin.packEmpty")}</p> : null}
      </section>

      {/* 亮色/暗色只属于 default 皮肤（terminal / 皮肤包有自己的固定配色，不跟主题走）。
          从「外观」设置移过来：选 default 皮肤时才出现这块配置。 */}
      {draft.workbenchSkin === "default" ? (
        <section className="nd-settings-group">
          <div className="nd-settings-group-head">
            <h3>{t("settings.theme")}</h3>
          </div>
          <div className="nd-settings-card">
            <div className="nd-settings-row">
              <div>
                <h4>{t("settings.theme")}</h4>
              </div>
              <div className="nd-settings-seg" role="group" aria-label={t("settings.theme")}>
                {THEMES.map((th) => (
                  <button
                    key={th}
                    type="button"
                    className={draft.theme === th ? "active" : ""}
                    onClick={() => onCommit({ theme: th as ThemePreference })}
                  >
                    {t(`settings.theme.${th}` as MessageKey)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {skinAccents.length > 0 ? (
        <section className="nd-settings-group">
          <div className="nd-settings-group-head">
            <h3>{t("settings.skin.accent")}</h3>
          </div>
          <div className="nd-skin-accents" role="group" aria-label={t("settings.skin.accent")}>
            {skinAccents.map((a) => (
              <button
                key={a}
                type="button"
                className={`nd-skin-accent ${draft.workbenchSkinAccent === a ? "selected" : ""}`}
                data-accent={a}
                style={
                  draft.workbenchSkin === "afterglow" ? afterglowSwatch(a) : selectedPack?.accentColors?.[a]
                    ? ({
                        "--sw-bg": selectedPack.accentColors[a]!.bg,
                        "--sw-fg": selectedPack.accentColors[a]!.fg,
                        "--sw-accent": selectedPack.accentColors[a]!.accent,
                      } as React.CSSProperties)
                    : undefined
                }
                onClick={() => onCommit({ workbenchSkinAccent: a })}
              >
                <span className="nd-skin-swatch" aria-hidden>
                  <i className="sw-title" />
                  <i className="sw-line" />
                  <i className="sw-line short" />
                  <i className="sw-bar" />
                  <span className="nd-skin-accent-check">
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M4 12.5l5 5L20 6.5" />
                    </svg>
                  </span>
                </span>
                {/* 皮肤包可自报变体显示名（accentNames），再回落到内置译名表，最后才是 id。 */}
                {accentLabel(a, selectedPack, t)}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {draft.workbenchSkin === "afterglow" ? <AfterglowControls value={draft.afterglow} wallpaper={draft.workbenchWallpaper} onCommit={onCommit} /> : null}

      {/* 背景图：包背景 + 自己上传的壁纸同一行；内置皮肤没有包背景时只剩上传格。 */}
      <section className="nd-settings-group">
        <div className="nd-settings-group-head">
          <h3>{t("settings.skin.bg")}</h3>
        </div>
        <div className="nd-settings-card">
          <SkinBgPicker
            pack={selectedPack}
            chosen={selectedPack ? draft.workbenchSkinBg[selectedPack.id] : undefined}
            chosenWallpaper={draft.workbenchWallpaper}
            onPick={(f, source) =>
              source === "pack"
                ? onCommit({
                    ...(selectedPack
                      ? { workbenchSkinBg: { ...draft.workbenchSkinBg, [selectedPack.id]: f } }
                      : {}),
                    workbenchWallpaper: "",
                  })
                : onCommit({ workbenchWallpaper: f })
            }
          />
        </div>
      </section>

      {/* 定时换背景：设置页不再展示（改由顶栏皮肤快切弹层的下拉控制），
          区块代码与文案保留，把 ROTATE_SECTION_IN_SETTINGS 改 true 即可回到设置页。 */}
      {ROTATE_SECTION_IN_SETTINGS || draft.workbenchSkin === "afterglow" ? (
        <section className="nd-settings-group">
          <div className="nd-settings-group-head">
            <h3>{t("settings.skin.wallpaperRotate")}</h3>
          </div>
          <div className="nd-settings-card">
            <div className="nd-settings-row nd-wall-rotate-row">
              <p>{t("settings.skin.wallpaperRotateHint")}</p>
              <div className="nd-wall-rotate-seg" role="group" aria-label={t("settings.skin.wallpaperRotate")}>
                {WALLPAPER_ROTATE_MIN.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={draft.workbenchWallpaperRotateMin === m ? "active" : ""}
                    onClick={() => onCommit({ workbenchWallpaperRotateMin: m })}
                  >
                    {t(m === 0 ? "settings.skin.wallpaperRotateOff" : (`settings.skin.wallpaperRotate.${m}` as MessageKey))}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {tab === "custom" ? (
        <section className="nd-settings-group">
          <div className="nd-settings-group-head">
            <h3>{t("settings.skin.custom")}</h3>
          </div>
          <button
            type="button"
            className={`nd-skin-upload ${dragging ? "is-dragover" : ""}`}
            disabled={busy}
            onClick={() => void handleInstall()}
          >
            <span className="nd-skin-upload-ico" aria-hidden>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 16V4m0 0l-4 4m4-4l4 4" />
                <path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3" />
              </svg>
            </span>
            <span>
              <span className="nd-skin-upload-title">{t("settings.skin.customUpload")}</span>
              <span className="nd-skin-upload-hint">{t("settings.skin.customUploadHint")}</span>
            </span>
          </button>
          <button
            type="button"
            className="nd-skin-folder"
            onClick={() => void invoke("skins:openFolder", {}).catch(() => {})}
          >
            {t("settings.skin.openFolder")}
          </button>
        </section>
      ) : null}
    </>
  );
}

/** 包预览图缩略图：包声明了 preview 就显示真图，否则回落默认示意图。 */
export function PackThumb({ id, rev }: { id: string; rev: number }) {
  const url = useSkinPreview(id, rev, true);
  if (url) return <img className="nd-skin-thumb-img" src={url} alt="" draggable={false} />;
  return <DefaultThumb />;
}

/**
 * 皮肤包卡：设置页与快切弹层共用。`onDelete` 缺省 = 自带包（随安装包装的 glass 等）——
 * 与内置皮肤同组展示，不给卸载键（删了下次启动也会被 ensureBundledSkins 重铺），
 * 右下角标「内置」而不是删除键。
 */
export function PackTile({ pack, selected, onPick, onDelete }: {
  pack: SkinPackCard;
  selected: boolean;
  onPick(): void;
  onDelete?: () => void;
}) {
  const t = useT();
  return (
    <div className={`nd-skin-card nd-skin-card-pack ${selected ? "selected" : ""}`}>
      <button type="button" className="nd-skin-card-pick" onClick={onPick} title={pack.description ?? pack.name}>
        <span className="nd-skin-thumb">
          <PackThumb id={pack.id} rev={pack.rev} />
          {selected ? (
            <span className="nd-skin-check" aria-hidden>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 12.5l5 5L20 6.5" />
              </svg>
            </span>
          ) : null}
        </span>
        <span className="nd-skin-name">{pack.name}</span>
      </button>
      {onDelete ? (
        <button
          type="button"
          className="nd-skin-card-del"
          title={t("settings.skin.packDelete")}
          aria-label={t("settings.skin.packDelete")}
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
            <path d="M5 5l14 14M19 5L5 19" />
          </svg>
        </button>
      ) : (
        <span className="nd-skin-card-tag">{t("settings.skin.packBundled")}</span>
      )}
    </div>
  );
}

/** 内置皮肤卡（default / terminal / aurora / whale-pond / mystic / food）。 */
function SkinCardBuiltin({ id, selected, pending, accent, onPick }: {
  id: WorkbenchSkin;
  selected: boolean;
  pending?: true;
  accent: string;
  onPick(): void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className={`nd-skin-card ${selected ? "selected" : ""}`}
      disabled={pending}
      onClick={onPick}
    >
      <span className="nd-skin-thumb">
        {id === "terminal" ? (
          <TerminalThumb accent={accent} />
        ) : id === "aurora" ? (
          <AuroraThumb accent={accent} />
        ) : id === "glass" ? (
          <GlassThumb accent={accent} />
        ) : id === "afterglow" ? (
          <GlassThumb accent={afterglowAccent(accent)} />
        ) : id === "default" ? (
          <DefaultPreviewImg className="nd-skin-thumb-img" />
        ) : id === "whale-pond" ? (
          <img className="nd-skin-thumb-img" src={previewWhalePond} alt="" draggable={false} />
        ) : (
          <DefaultThumb />
        )}
        {pending ? <span className="nd-skin-badge-soon">{t("settings.skin.comingSoon")}</span> : null}
        <span className="nd-skin-check" aria-hidden>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 12.5l5 5L20 6.5" />
          </svg>
        </span>
      </span>
      <span className="nd-skin-name">{t(`settings.workbenchSkin.${id}` as MessageKey)}</span>
    </button>
  );
}

/* ---------------------------------------------------------------- */
/* 预览：整壳快照（default 用语义变量跟随主题，terminal 固定磷光配色） */
/* ---------------------------------------------------------------- */

function SkinPreview({ skin, accent, packPreview }: { skin: WorkbenchSkin; accent: string; packPreview?: string | null }) {
  // 皮肤包声明了预览图：大预览直接展示包图（作者对观感最诚实的表达）。
  if (packPreview) {
    return (
      <div className="nd-skin-preview pack">
        <img className="nd-skin-stage-img" src={packPreview} alt="" draggable={false} />
      </div>
    );
  }
  if (skin === "whale-pond") {
    // 鲸池：整壳真机快照（鲸鱼壁纸 + 侧栏 + 消息流 + composer 全在图里）。
    return (
      <div className="nd-skin-preview pack">
        <img className="nd-skin-stage-img" src={previewWhalePond} alt="" draggable={false} />
      </div>
    );
  }
  if (skin === "aurora") {
    return (
      <div className="nd-skin-preview aurora" style={auroraVars(accent)}>
        <AuroraShell />
      </div>
    );
  }
  if (skin === "glass" || skin === "afterglow") {
    const afterglow = skin === "afterglow";
    return (
      <div className="nd-skin-preview glass" style={glassVars(afterglow ? afterglowAccent(accent) : accent)}>
        <GlassShell title={afterglow ? "LAJI — AFTERGLOW" : "LAJI — GLASS"} />
      </div>
    );
  }
  if (skin !== "terminal") {
    // default 皮肤：真机截图快照，浅色/深色两套随主题切换。
    return (
      <div className="nd-skin-preview pack">
        <DefaultPreviewImg className="nd-skin-stage-img" />
      </div>
    );
  }
  return (
    <div className="nd-skin-preview tty" data-accent={accent}>
      <TerminalShell />
    </div>
  );
}

/** 当前生效主题（App 写在 <html data-theme>；跟随系统时设置项是 "system"，这里读解析值）。 */
function useResolvedTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(() => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
  useEffect(() => {
    const el = document.documentElement;
    const obs = new MutationObserver(() => setTheme(el.dataset.theme === "dark" ? "dark" : "light"));
    obs.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return theme;
}

/** 默认皮肤预览图：浅色 / 深色两套真机截图，按当前主题取。 */
export function DefaultPreviewImg({ className }: { className: string }) {
  const theme = useResolvedTheme();
  return <img className={className} src={theme === "dark" ? previewDefaultDark : previewDefaultLight} alt="" draggable={false} />;
}

function TerminalShell() {
  return (
    <>
      <div className="nsp-titlebar">
        <span className="nsp-logo tty" />
        <span className="nsp-title">LAJI — TTY</span>
        <span className="nsp-ctrls">
          <i />
          <i />
          <i />
        </span>
      </div>
      <div className="nsp-main">
        <div className="nsp-tree tty">
          <span className="nsp-tty-line hl">▸ fix-hmr ●</span>
          <span className="nsp-tty-line">▸ vitest-run</span>
          <span className="nsp-tty-line">▸ git-panel</span>
          <span className="nsp-tty-line dim">3 sessions ⎇ main</span>
        </div>
        <div className="nsp-chat tty">
          <span className="nsp-tty-line hl">❯ laji run --session fix-hmr</span>
          <span className="nsp-tty-line">┌─ PLAN ─────────</span>
          <span className="nsp-tty-line hl">│ polling=2s</span>
          <span className="nsp-tty-line">└────────────────</span>
          <span className="nsp-tty-line hl">❯ <span className="nsp-caret" /></span>
        </div>
        <div className="nsp-rail tty">
          <i className="on" />
          <i />
          <i />
          <span className="nsp-rail-spacer" />
          <i />
        </div>
      </div>
      <div className="nsp-statusline">
        <span className="mode">NORMAL</span>
        <span>⎇ main</span>
        <span className="nsp-status-right">11:59</span>
      </div>
    </>
  );
}

/* ------------------------------- */
/* 卡片缩略图（迷你窗口示意）      */
/* ------------------------------- */

/** 皮肤卡缩略图；顶栏 SkinQuickPopover 复用。 */
export function DefaultThumb() {
  return (
    <span className="nd-skin-thumb-win">
      <span className="ntw-bar">
        <i />
        <i />
      </span>
      <span className="ntw-body">
        <span className="ntw-side" />
        <span className="ntw-main">
          <span className="ntw-bubble left" />
          <span className="ntw-bubble right" />
          <span className="nsp-line w70" />
          <span className="nsp-line w48" />
        </span>
      </span>
    </span>
  );
}

/** 终端皮肤卡缩略图；顶栏 SkinQuickPopover 复用。 */
export function TerminalThumb({ accent }: { accent: string }) {
  return (
    <span className={`nd-skin-thumb-tty ${accent !== "green" ? accent : ""}`}>
      <span className="hl">❯ laji run</span>
      <span className="dim">[boot] vite ready</span>
      <span>┌─ PLAN ──────</span>
      <span className="hl">│ polling=2s</span>
      <span>└─────────────</span>
      <span className="hl">❯ <span className="nsp-caret" /></span>
    </span>
  );
}

/* ------------------------------- */
/* aurora（清透玻璃）卡片与预览      */
/* ------------------------------- */

/** 主色 hue 与渐变尾 hue：CSS 侧只读 `--au-h` / `--au-h2` 两个数。 */
const AURORA_HUES: Record<string, [number, number]> = {
  sakura: [336, 268],
  sky: [210, 186],
  mint: [158, 188],
  lilac: [268, 320],
};

function auroraVars(accent: string): CSSProperties {
  const [h, h2] = AURORA_HUES[accent] ?? AURORA_HUES.sakura ?? [336, 268];
  return { "--au-h": String(h), "--au-h2": String(h2) } as CSSProperties;
}

/** 皮肤卡缩略图：复用 `ntw-*` 骨架，只换配色。 */
export function AuroraThumb({ accent }: { accent: string }) {
  return (
    <span className="nd-skin-thumb-win nd-au-thumb" style={auroraVars(accent)}>
      <span className="ntw-bar">
        <i />
        <i />
      </span>
      <span className="ntw-body">
        <span className="ntw-side" />
        <span className="ntw-main">
          <span className="ntw-bubble left" />
          <span className="ntw-bubble right" />
          <span className="nsp-line w70" />
          <span className="nsp-line w48" />
        </span>
      </span>
    </span>
  );
}

/** 大预览：复用 `nsp-*` 骨架（与 TerminalShell 同构，不写终端字符）。 */
function AuroraShell() {
  return (
    <>
      <div className="nsp-titlebar">
        <span className="nsp-logo" />
        <span className="nsp-title">LAJI — AURORA</span>
        <span className="nsp-ctrls">
          <i />
          <i />
          <i />
        </span>
      </div>
      <div className="nsp-main">
        <div className="nsp-tree">
          <span className="nsp-line w70" />
          <span className="nsp-line w55" />
          <span className="nsp-line w62" />
          <span className="nsp-line w48" />
        </div>
        <div className="nsp-chat">
          <span className="nsp-bubble left" />
          <span className="nsp-bubble right" />
          <span className="nsp-line w70" />
          <span className="nsp-line w66" />
        </div>
        <div className="nsp-rail">
          <i className="on" />
          <i />
          <i />
          <span className="nsp-rail-spacer" />
          <i />
        </div>
      </div>
      <div className="nsp-statusline">
        <span className="mode">AUTO</span>
        <span>⎇ main</span>
        <span className="nsp-status-right">11:59</span>
      </div>
    </>
  );
}

/* ------------------------------- */
/* glass（玻璃态）卡片与预览        */
/* ------------------------------- */

/**
 * 每套配色的四色：底（--aw-abyss）/ 侧壁（--aw-shelf）/ 主光（--aw-glow）/ 文字（--aw-ink）。
 * 色值取自 glass.css 各自的变体块；浅色四套（paper / seaglass / dawn / moss）底很亮，
 * 所以缩略图与预览的线条、边框统一用 `--gl-ink` 派生的透明色，不写死白。
 */
const GLASS_PALETTE: Record<string, readonly [string, string, string, string]> = {
  afterglow: ["#18141e", "#74445d", "#f1bb91", "#f6efe8"],
  orchid: ["#18141e", "#584484", "#d7b4ff", "#f6efe8"],
  lagoon: ["#18141e", "#28585c", "#a0e9da", "#f6efe8"],
  abyss: ["#061729", "#174e73", "#57d7ff", "#e6f5ff"],
  graphite: ["#1b1b1b", "#2b2b2b", "#4c8fe0", "#d4d4d4"],
  paper: ["#f7f8f9", "#e6e9ec", "#1677ff", "#24292f"],
  calm: ["#061620", "#0f3a4a", "#5ecfd8", "#e6f4f9"],
  aurora: ["#05070f", "#2a2450", "#7ee0d6", "#eaeaf9"],
  celadon: ["#152124", "#335052", "#b7e2d0", "#eff5f2"],
  verdigris: ["#0a1512", "#1f4a3c", "#e6b060", "#eef5ee"],
  mint: ["#04140f", "#0e4d3c", "#4fe3b0", "#e4fff4"],
  coral: ["#180c09", "#5a2a20", "#ff8f7a", "#ffe9e2"],
  lilac: ["#0c0918", "#3b2f6b", "#b79bff", "#efe7ff"],
  polar: ["#050a12", "#1d3355", "#8fb6ff", "#eaf1ff"],
  seaglass: ["#eefbfe", "#d6f0f8", "#0c9fbd", "#0b2532"],
  dawn: ["#fff8f1", "#ffe6cf", "#f08a4b", "#33200f"],
  moss: ["#f4faf0", "#dcecd2", "#4b8a3a", "#15260f"],
};

export function afterglowAccent(accent: string) {
  return accent === "orchid" || accent === "lagoon" ? accent : "afterglow";
}

export function afterglowSwatch(accent: string): CSSProperties {
  const [bg, , glow, ink] = GLASS_PALETTE[afterglowAccent(accent)]!;
  return { "--sw-bg": bg, "--sw-fg": ink, "--sw-accent": glow } as CSSProperties;
}

function glassVars(accent: string): CSSProperties {
  const [bg, wall, glow, ink] =
    GLASS_PALETTE[accent] ?? GLASS_PALETTE.abyss ?? ["#061729", "#174e73", "#57d7ff", "#e6f5ff"];
  return { "--gl-bg": bg, "--gl-wall": wall, "--gl-glow": glow, "--gl-ink": ink } as CSSProperties;
}

/** 玻璃态皮肤卡缩略图：复用 `ntw-*` 骨架，底色换成缩略尺寸下仍看得出玻璃的海色渐变。 */
export function GlassThumb({ accent }: { accent: string }) {
  return (
    <span className="nd-skin-thumb-win nd-gl-thumb" style={glassVars(accent)}>
      <span className="ntw-bar">
        <i />
        <i />
      </span>
      <span className="ntw-body">
        <span className="ntw-side" />
        <span className="ntw-main">
          <span className="ntw-bubble left" />
          <span className="ntw-bubble right" />
          <span className="nsp-line w70" />
          <span className="nsp-line w48" />
        </span>
      </span>
    </span>
  );
}

/** 玻璃态大预览：顶栏 / 玻璃侧栏 / 两个玻璃卡 / composer 玻璃条，全跟 `--gl-*` 走。 */
function GlassShell({ title }: { title: string }) {
  return (
    <>
      <div className="nsp-titlebar">
        <span className="nsp-logo" />
        <span className="nsp-title">{title}</span>
        <span className="nsp-ctrls">
          <i />
          <i />
          <i />
        </span>
      </div>
      <div className="nsp-main">
        <div className="nsp-tree">
          <span className="nsp-line w70" />
          <span className="nsp-line w55" />
          <span className="nsp-line w62" />
          <span className="nsp-line w48" />
        </div>
        <div className="nsp-chat">
          <span className="nsp-glass-card">
            <span className="nsp-line w70" />
            <span className="nsp-line w55" />
          </span>
          <span className="nsp-bubble right" />
          <span className="nsp-glass-card">
            <span className="nsp-line w62" />
            <span className="nsp-line w48" />
          </span>
          <span className="nsp-glass-composer" />
        </div>
        <div className="nsp-rail">
          <i className="on" />
          <i />
          <i />
          <span className="nsp-rail-spacer" />
          <i />
        </div>
      </div>
      <div className="nsp-statusline">
        <span className="mode">AUTO</span>
        <span>⎇ main</span>
        <span className="nsp-status-right">11:59</span>
      </div>
    </>
  );
}
