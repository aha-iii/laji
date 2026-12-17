/**
 * 用户壁纸库：`userData/skin-wallpapers/` 下的扁平图片文件。
 *
 * 与皮肤包背景分开存：包背景随包安装/卸载消失，用户自己上传的壁纸要在换皮肤、
 * 重装包、删包之后都还在，所以走一个独立目录 + 独立设置字段（workbenchWallpaper）。
 * 读取一律转 data URL（渲染层 CSP 只放行 data:/blob: 图片），非法名 / 越界 / 超限返回 null。
 */

import fs from "node:fs";
import path from "node:path";
import { STUDIO_MEDIA_SCHEME } from "../shared/studio-media-path";

import { VIDEO_WALLPAPER_EXT, WALLPAPER_EXT } from "../shared/settings";
import type { SkinWallpaperDto } from "../shared/skin-pack";

/** 单张壁纸的上限：4K 壁纸通常 3–12MB，留足余量但不让人把 200MB 原图塞进来。 */
const WALLPAPER_MAX_BYTES = 32 * 1024 * 1024;
export const WALLPAPER_MEDIA_HOST = "wallpapers";

const MIME = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".bmp", "image/bmp"],
  [".avif", "image/avif"],
]);

export function skinWallpapersDir(userDataDir: string): string {
  return path.join(userDataDir, "skin-wallpapers");
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** 扁平文件名 + 图片扩展名，双保险挡住 `..\\` 之类的越界名。 */
function isValidName(file: string): boolean {
  if (file.length === 0 || file.length > 160) return false;
  if (file.includes("/") || file.includes("\\") || file.startsWith(".")) return false;
  return WALLPAPER_EXT.test(file);
}

/** 目录里的壁纸清单（按文件名排序，轮播就靠这个顺序）；目录不存在返回 []。 */
export function listUserWallpapers(userDataDir: string): SkinWallpaperDto[] {
  const dir = skinWallpapersDir(userDataDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SkinWallpaperDto[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b, "zh-CN"))) {
    if (!isValidName(name)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (!st.isFile() || st.size > WALLPAPER_MAX_BYTES) continue;
      out.push({ file: name, size: st.size });
    } catch {
      /* 单项读不到就跳过，不让一张坏图毁掉整个列表 */
    }
  }
  return out;
}

/**
 * 把用户选中的图片复制进壁纸库。重名不覆盖：追加 `-2`、`-3`…，
 * 这样上传同一张图两次不会把先前那张悄悄换成新的。返回导入后的文件名（按源顺序）。
 */
export function importUserWallpapers(userDataDir: string, sources: readonly string[]): string[] {
  const dir = skinWallpapersDir(userDataDir);
  ensureDir(dir);
  const taken = new Set(fs.readdirSync(dir));
  const imported: string[] = [];
  for (const src of sources) {
    const base = path.basename(src);
    const ext = path.extname(base).toLowerCase();
    if (!isValidName(base)) continue;
    let name = base;
    let n = 2;
    const stem = base.slice(0, base.length - ext.length);
    while (taken.has(name)) {
      name = `${stem}-${n}${ext}`;
      n += 1;
    }
    try {
      const st = fs.statSync(src);
      if (!isValidName(name) || !st.isFile() || st.size > WALLPAPER_MAX_BYTES) continue;
      fs.copyFileSync(src, path.join(dir, name));
      taken.add(name);
      imported.push(name);
    } catch {
      /* 源文件被删 / 无权限：跳过这一张，其余照常导入 */
    }
  }
  return imported;
}

/** 一张壁纸 → data URL；非法名 / 缺文件 / 超限 / 非图片返回 null。 */
export function readUserWallpaper(userDataDir: string, file: string): string | null {
  if (!isValidName(file)) return null;
  if (VIDEO_WALLPAPER_EXT.test(file)) {
    return resolveVideoWallpaper(userDataDir, file)
      ? `${STUDIO_MEDIA_SCHEME}://${WALLPAPER_MEDIA_HOST}/${encodeURIComponent(file)}`
      : null;
  }
  const full = path.join(skinWallpapersDir(userDataDir), file);
  const mime = MIME.get(path.extname(full).toLowerCase());
  if (!mime) return null;
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > WALLPAPER_MAX_BYTES) return null;
    return `data:${mime};base64,${fs.readFileSync(full).toString("base64")}`;
  } catch {
    return null;
  }
}

export function resolveVideoWallpaper(userDataDir: string, file: string): string | null {
  if (!isValidName(file) || !VIDEO_WALLPAPER_EXT.test(file)) return null;
  try {
    const root = fs.realpathSync(skinWallpapersDir(userDataDir));
    const candidate = fs.realpathSync(path.join(root, file));
    if (path.dirname(candidate) !== root || !VIDEO_WALLPAPER_EXT.test(candidate)) return null;
    const info = fs.statSync(candidate);
    return info.isFile() && info.size <= WALLPAPER_MAX_BYTES ? candidate : null;
  } catch {
    return null;
  }
}

/** 删一张壁纸；返回是否真删掉了（清单由调用方重新扫）。 */
export function deleteUserWallpaper(userDataDir: string, file: string): boolean {
  if (!isValidName(file)) return false;
  try {
    fs.unlinkSync(path.join(skinWallpapersDir(userDataDir), file));
    return true;
  } catch {
    return false;
  }
}
