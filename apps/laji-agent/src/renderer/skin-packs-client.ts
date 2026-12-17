/**
 * 皮肤包（userData/skins/）renderer 侧客户端：列表缓存 + 刷新 + CSS 注入。
 *
 * 包皮肤是纯 CSS 换肤（default 骨架），主进程扫描目录返回卡片；CSS 全文按需
 * `skins:readCss` 拉取，以卡片 rev（目录 mtime）为缓存键 —— 同 id 重复安装后
 * rev 变化，注入的 <style> 会跟着换新，实现「上传即替换」。
 */

import { useCallback, useEffect, useState } from "react";

import type { SkinPackCard, SkinWallpaperDto } from "../shared/skin-pack";
import { setInstalledPackSkins } from "../shared/settings";
import { invoke } from "./bridge";

let cache: SkinPackCard[] | null = null;
let inflight: Promise<SkinPackCard[]> | null = null;
const listeners = new Set<(packs: SkinPackCard[]) => void>();

function publish(packs: SkinPackCard[]): Promise<void> {
  cache = packs;
  setInstalledPackSkins(packs.map((p) => ({ id: p.id, accents: p.accents, defaultAccent: p.defaultAccent })));
  // 先同步通知 UI（列表要立即出现），预取的 promise 交回给调用方 await：
  // 启动路径需要「列表 + 包 CSS」都到位，才能保证首帧就命中缓存同步注入。
  const prefetch = prefetchPackCss(packs);
  for (const fn of listeners) fn(packs);
  return prefetch;
}

/** 拉取（带去重）已安装皮肤包列表；失败返回 [] 且**不缓存**，下次调用重试。 */
export async function loadSkinPacks(): Promise<SkinPackCard[]> {
  if (cache) return cache;
  inflight ??= invoke("skins:list", {})
    .then(async (packs) => {
      // 等包 CSS 预取完再返回：调用方（启动时）紧接着要应用 settings，
      // applySkinPackCss 只有命中缓存才能在上屏前同步注入，否则首帧无样式再闪一下。
      await publish(packs);
      return packs;
    })
    .catch(() => {
      // 主进程还没起来 / 旧版本没有该通道：不写 cache，否则整场会话都看不到皮肤包。
      // 也不清空注册表 —— 清空会让下一次 normalizeSettings 把用户选的包皮肤判成
      // 非法值，再随 settings:set 写回磁盘就成了永久丢失。
      return [] as SkinPackCard[];
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** 强制重扫（安装/删除后调）。 */
export async function refreshSkinPacks(): Promise<SkinPackCard[]> {
  cache = null;
  return loadSkinPacks();
}

/**
 * 包目录轮询：skins:list 很便宜（几个小文件的 readdir + json 解析），5s 一次。
 * rev 总和没变就不发布（避免无谓的重渲染）；变了才 publish —— 这样**手改 skin.json /
 * 手动替换包文件**（不走安装通道）也能在 5s 内生效，不用重装。
 */
let pollTimer: number | null = null;
let polling = false;
export function startSkinPacksPoll(): void {
  if (pollTimer !== null || polling) return;
  polling = true;
  pollTimer = window.setInterval(() => {
    void invoke("skins:list", {})
      .then((packs) => {
        const next = packs ?? [];
        const nextRev = next.reduce((n, p) => n + p.rev, 0);
        const curRev = cache?.reduce((n, p) => n + p.rev, 0);
        if (curRev !== undefined && nextRev === curRev) return;
        void publish(next);
      })
      .catch(() => {
        /* 轮询失败静默：下一轮再试 */
      });
  }, 5_000);
}

/** 组件 hook：已安装皮肤包 + rev。`fresh` = 挂载时强制重扫（设置页用，目录可能被手动动过）。 */
export function useSkinPacks(opts?: { fresh?: boolean }): { packs: SkinPackCard[]; rev: number; refresh(): void } {
  const [packs, setPacks] = useState<SkinPackCard[]>(cache ?? []);
  const [rev, setRev] = useState(cache?.reduce((n, p) => n + p.rev, 0) ?? 0);
  const fresh = opts?.fresh === true;
  useEffect(() => {
    const update = (next: SkinPackCard[]) => {
      setPacks(next);
      setRev(next.reduce((n, p) => n + p.rev, 0));
    };
    listeners.add(update);
    startSkinPacksPoll();
    void (fresh ? refreshSkinPacks() : loadSkinPacks());
    return () => {
      listeners.delete(update);
    };
    // fresh 是挂载期常量，不入依赖（否则每次渲染都重扫）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const refresh = useCallback(() => {
    void refreshSkinPacks();
  }, []);
  return { packs, rev, refresh };
}

/* ── 骨架 / 窗控配色查询（同步，读缓存） ──────────────────────────── */

/**
 * 包声明的组件骨架 id（"mystic" | "food" | "terminal"…）。
 * 非包皮肤 / 未知包 / 未声明返回 undefined（= default 骨架）。session-skins 用。
 */
export function packSkeletonFor(skin: string): string | undefined {
  return cache?.find((p) => p.id === skin)?.skeleton;
}

/**
 * 包要求的整壳主题（"dark" | "light"）。非包皮肤 / 未知包 / 未声明返回 undefined
 * （= 跟随用户主题）。App 用它覆盖 dataset.theme，防止暗色包在亮色主题下漏白。
 * accent 命中包的 `themeByAccent` 时优先用它（一个包里深浅混排）。
 */
export function packThemeFor(skin: string, accent?: string): "dark" | "light" | undefined {
  // 内置皮肤的整壳主题由 `builtinSkinTheme()` 决定（含按配色的例外）。
  // 老版本把 glass 当包装进 userData，残留清单不能反过来盖掉内置表。
  if (skin === "glass") return undefined;
  const pack = cache?.find((p) => p.id === skin);
  if (!pack) return undefined;
  return (accent !== undefined ? pack.themeByAccent?.[accent] : undefined) ?? pack.theme;
}

/**
 * 包是否要求侧栏可折叠（skin.json `sidebarCollapse: true`）。
 * 非包皮肤 / 未知包 / 未声明返回 false（侧栏宽度固定，与改动前一致）。
 */
export function packSidebarCollapseFor(skin: string): boolean {
  return cache?.find((p) => p.id === skin)?.sidebarCollapse === true;
}

/* ── 预览图（包声明 skin.json preview → data URL） ────────────────── */

const previewCache = new Map<string, { rev: number; url: string | null }>();

/**
 * 拉取包预览图（rev 作缓存键，同包重装后自动失效重取）。
 * 无图 / 拉取失败 → null，UI 回落默认示意图。
 */
export async function loadSkinPreview(id: string, rev: number, file?: string): Promise<string | null> {
  const key = `${id}/${file ?? ""}`;
  const hit = previewCache.get(key);
  if (hit && hit.rev === rev) return hit.url;
  const url = await invoke("skins:preview", { id, file })
    .then((u) => (typeof u === "string" ? u : null))
    .catch(() => null);
  previewCache.set(key, { rev, url });
  return url;
}

/** 组件 hook：包预览图（懒加载，图片到位后单独触发重渲染）。 */
export function useSkinPreview(id: string | undefined, rev: number, enabled: boolean, file?: string): string | null {
  const cacheKey = `${id ?? ""}/${file ?? ""}`;
  const [url, setUrl] = useState<string | null>(() => (id ? previewCache.get(cacheKey)?.url ?? null : null));
  useEffect(() => {
    // 不指向包（内置皮肤 / 包没了）→ 必须清掉旧图，否则换皮肤时大预览残留上一个包的图。
    if (!id || !enabled) {
      setUrl((cur) => (cur === null ? cur : null));
      return;
    }
    // 换包 / 换按背景的预览图：先同步落目标图的缓存值（无则清空），避免上一张图闪一下再被替换。
    setUrl(previewCache.get(cacheKey)?.url ?? null);
    let alive = true;
    void loadSkinPreview(id, rev, file).then((u) => {
      if (alive) setUrl(u);
    });
    return () => {
      alive = false;
    };
  }, [id, rev, enabled, cacheKey]);
  return url;
}

/* ── 背景图（包声明 skin.json backgrounds → data URL → --laji-skin-wallpaper） ── */

const bgCache = new Map<string, { rev: number; url: string | null }>();

/**
 * 拉取包内一张背景图（skin.json `backgrounds` 声明的文件名），data URL。
 * 缓存键 = `<id>/<file>` + rev（重装包后失效重取）；非法名 / 缺文件 → null。
 */
export async function loadSkinBackground(id: string, file: string, rev: number): Promise<string | null> {
  const key = `${id}/${file}`;
  const hit = bgCache.get(key);
  if (hit && hit.rev === rev) return hit.url;
  const url = await invoke("skins:background", { id, file })
    .then((u) => (typeof u === "string" ? u : null))
    .catch(() => null);
  bgCache.set(key, { rev, url });
  return url;
}

/* ── 用户壁纸库（userData/skin-wallpapers/）：自己上传的背景图 ── */

const wallCache = new Map<string, string | null>();

/** 已上传壁纸清单（主进程按文件名排序，轮播顺序就是它）。 */
export async function listWallpapers(): Promise<SkinWallpaperDto[]> {
  return invoke("skins:wallpapers", {}).catch(() => [] as SkinWallpaperDto[]);
}

/** 开原生多选框导入图片（可多选）；null = 取消，否则 = 本次导入的文件名。 */
export async function uploadWallpapers(): Promise<string[] | null> {
  return invoke("skins:wallpaperUpload", {}).catch(() => null);
}

/** 删一张壁纸，返回剩余清单（带上清缓存）。 */
export async function deleteWallpaper(file: string): Promise<SkinWallpaperDto[]> {
  wallCache.delete(file);
  return invoke("skins:wallpaperDelete", { file }).catch(() => [] as SkinWallpaperDto[]);
}

/** 一张用户壁纸 → data URL（缓存住，切来切去不重复跑 IPC）。 */
export async function loadWallpaper(file: string): Promise<string | null> {
  const hit = wallCache.get(file);
  if (hit !== undefined) return hit;
  const url = await invoke("skins:wallpaper", { file })
    .then((u) => (typeof u === "string" ? u : null))
    .catch(() => null);
  wallCache.set(file, url);
  return url;
}

/* ── 壁纸 caption 染色（titleBarOverlay 不能透明，用「壁纸顶部主色 + scrim」近似融入） ── */

/** 解析 CSS 颜色字符串里的 rgb/rgba 三元组；解析不了返回 null。 */
function parseRgb(color: string): [number, number, number] | null {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(color);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * 计算壁纸可视顶带的平均色，叠上当前生效的 `--laji-wallpaper-scrim`（包 CSS 可按
 * 变体覆写，从根节点读实际值），得到原生 caption 条应铺的底色（#rrggbb）。
 * 采样做 cover/center 映射：壁纸铺满视口时窗口顶端对应到源图的行带，不是源图首行。
 * 取不到（解码失败等）返回 null，主进程退回包声明的 chrome 配色。
 */
export async function wallpaperTopTint(url: string): Promise<string | null> {
  if (!url.startsWith("data:image")) return null;
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    if (iw === 0 || ih === 0) return null;
    // cover + center：缩放取大者，垂直方向居中裁切 → 算出可视顶带在源图里的 y 范围。
    const vw = window.innerWidth || iw;
    const vh = window.innerHeight || ih;
    const scale = Math.max(vw / iw, vh / ih);
    const offsetY = (vh - ih * scale) / 2;
    const srcY = Math.max(0, -offsetY / scale);
    const bandH = Math.max(2, Math.min(ih - srcY, (vh * 0.08) / scale));
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 16;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, srcY, iw, bandH, 0, 0, canvas.width, canvas.height);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let r = 0;
    let g = 0;
    let b = 0;
    for (let i = 0; i < data.length; i += 4) {
      r += data[i] ?? 0;
      g += data[i + 1] ?? 0;
      b += data[i + 2] ?? 0;
    }
    const n = data.length / 4;
    r /= n;
    g /= n;
    b /= n;
    const scrimRaw = getComputedStyle(document.documentElement).getPropertyValue("--laji-wallpaper-scrim").trim();
    const scrim = parseRgb(scrimRaw);
    const aRaw = /rgba?\([^)]*?,\s*([\d.]+)\s*\)/.exec(scrimRaw ?? "")?.[1];
    // rgb() 尾组也会被上面的正则抓到（值 ≤255），只有确实是 0~1 的小数才当 alpha。
    const aNum = aRaw !== undefined ? Number(aRaw) : NaN;
    const alpha = Number.isFinite(aNum) && aNum >= 0 && aNum <= 1 ? aNum : 0.62;
    const mix = scrim ?? [255, 255, 255];
    const hex = (v: number) => Math.round(v).toString(16).padStart(2, "0");
    return `#${hex(alpha * mix[0] + (1 - alpha) * r)}${hex(alpha * mix[1] + (1 - alpha) * g)}${hex(alpha * mix[2] + (1 - alpha) * b)}`;
  } catch {
    return null;
  }
}

/* ── 吉祥物（包声明 skin.json mascots → 内联 svg / img） ──────────────── */

const mascotCache = new Map<string, { rev: number; payload: SkinMascotPayload | null }>();

export type SkinMascotPayload =
  | { kind: "svg"; text: string }
  | { kind: "img"; url: string };

/**
 * 拉取一只吉祥物。svg → 内联 markup（包内可用 class 做内部动画）；
 * 其他格式 → data URL 走 img。缓存键 = `<id>/<file>` + rev。
 */
export async function loadSkinMascot(id: string, file: string, rev: number): Promise<SkinMascotPayload | null> {
  const key = `${id}/${file}`;
  const hit = mascotCache.get(key);
  if (hit && hit.rev === rev) return hit.payload;
  const url = await invoke("skins:background", { id, file })
    .then((u) => (typeof u === "string" ? u : null))
    .catch(() => null);
  if (!url) {
    mascotCache.set(key, { rev, payload: null });
    return null;
  }
  let payload: SkinMascotPayload = { kind: "img", url };
  if (url.startsWith("data:image/svg")) {
    try {
      const text = await fetch(url).then((r) => (r.ok ? r.text() : null));
      if (text) payload = { kind: "svg", text };
    } catch {
      /* 内联失败退回 img 展示 */
    }
  }
  mascotCache.set(key, { rev, payload });
  return payload;
}

/* ── CSS 注入 ─────────────────────────────────────────────────────── */

const STYLE_ID = "laji-skin-pack-css";

/** 包 CSS 客户端缓存：rev 作键的一部分，重装后自动失效。切换皮肤时命中即可同步注入，消除异步闪帧。 */
const cssCache = new Map<string, { rev: number; css: string }>();

/**
 * 切到包皮肤：注入该包的 skin.css；切回内置皮肤：移除注入。
 * CSS 缓存命中时同步注入（配合 App.tsx 的 useLayoutEffect，绘制前就位）；
 * 未命中走 IPC 拉取并写缓存。拉取失败（包被手动删掉等）也移除 —— 视觉回落 default 骨架，无害。
 */
export async function applySkinPackCss(skin: string, rev: number): Promise<void> {
  const existing = document.getElementById(STYLE_ID);
  const builtin =
    skin === "default" ||
    skin === "terminal" ||
    skin === "glass" ||
    skin === "aurora" ||
    skin === "afterglow" ||
    skin === "whale-pond" ||
    skin === "mystic" ||
    skin === "food";
  if (builtin) {
    existing?.remove();
    return;
  }
  const hit = cssCache.get(skin);
  if (hit && hit.rev === rev) {
    injectPackCss(skin, rev, hit.css);
    return;
  }
  const css = await invoke("skins:readCss", { id: skin }).catch(() => null);
  if (css === null) {
    existing?.remove();
    return;
  }
  cssCache.set(skin, { rev, css: typeof css === "string" ? css : String(css) });
  injectPackCss(skin, rev, typeof css === "string" ? css : String(css));
}

function injectPackCss(skin: string, rev: number, css: string): void {
  const existing = document.getElementById(STYLE_ID);
  let el = existing instanceof HTMLStyleElement ? existing : null;
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    document.head.appendChild(el);
  }
  el.dataset.packId = skin;
  el.dataset.packRev = String(rev);
  el.textContent = css;
}

/** 预取包 CSS（列表加载后执行并 await）：首次切换也能命中缓存，不等 IPC。 */
function prefetchPackCss(packs: SkinPackCard[]): Promise<void> {
  const ids = new Set(packs.map((p) => p.id));
  // 清掉已删除包的缓存，防泄漏。
  for (const id of cssCache.keys()) {
    if (!ids.has(id)) cssCache.delete(id);
  }
  return Promise.all(
    packs.map(async (p) => {
      const hit = cssCache.get(p.id);
      if (hit && hit.rev === p.rev) return;
      try {
        const css = await invoke("skins:readCss", { id: p.id });
        if (typeof css === "string") cssCache.set(p.id, { rev: p.rev, css });
      } catch {
        /* 预取失败无所谓：切换时会重走 applySkinPackCss 的拉取路径 */
      }
    }),
  ).then(() => undefined);
}
