// 皮肤包目录加载器：扫描 `userData/skins/<id>/skin.json`，读取 CSS、安装 zip、删除。
//
// 与 `expert-pack.ts` 同一套 zip 约定：`tar -xf` 解压（Windows 内置 bsdtar 支持 zip，
// 必须带 windowsHide —— 见 2026-10-18 记忆），清单在 zip 根或一级子目录皆可。
// 安装 = 校验清单后整体替换 `skins/<id>/`（先拷到 `<id>.incoming` 再换名，失败不留半包）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import {
  SKIN_MANIFEST_FILE,
  SKIN_PREVIEW_MIME,
  SKIN_PREVIEW_MAX_BYTES,
  SKIN_STYLESHEET_FILE,
  isValidSkinPackId,
  isValidSkinPreviewName,
  parseSkinPackManifest,
  type SkinPackCard,
  type SkinPackManifest,
} from "../shared/skin-pack";
import { setInstalledPackSkins, WORKBENCH_SKINS } from "../shared/settings";

/** 皮肤包安装根：`<userData>/skins/`。 */
export function skinPacksRoot(userDataDir: string): string {
  return path.join(userDataDir, "skins");
}

/** `<resourcesPath>/skins`：随安装包自带的皮肤包源目录；开发态通常不存在。 */
export function bundledSkinsDir(): string | null {
  const root = process.resourcesPath;
  if (!root) return null;
  const dir = path.join(root, "skins");
  return fs.existsSync(dir) ? dir : null;
}

/** 自带包 id 集合（`<resources>/skins` 下的一级目录名）；无自带包时为空。 */
function bundledSkinIds(): ReadonlySet<string> {
  const src = bundledSkinsDir();
  if (!src) return new Set();
  try {
    return new Set(
      fs
        .readdirSync(src, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  } catch {
    return new Set();
  }
}

/**
 * 主进程侧包注册表同步：`normalizeSettings` 靠它放行 / 拦截包皮肤 id。
 *
 * 必须在 `new StateStore` **之前**调一次：StateStore 构造时就会
 * `parseUserSettingsDocument` → `normalizeSettings`，注册表若还是空的，
 * 用户选的包皮肤会被当成非法 id 抹回 default，随后任意一次状态写盘
 * 就把它永久固化 —— 重启后皮肤自己变回默认。
 */
export function syncPackSkinRegistry(userDataDir: string, packs?: SkinPackCard[]): void {
  try {
    const list = packs ?? listSkinPacks(userDataDir);
    setInstalledPackSkins(list.map((p) => ({ id: p.id, accents: p.accents, defaultAccent: p.defaultAccent })));
  } catch {
    /* userData 未就绪等：注册表留空，normalize 回落 default，不阻塞启动 */
  }
}

function manifestPath(packDir: string): string {
  return path.join(packDir, SKIN_MANIFEST_FILE);
}

function readManifest(packDir: string): SkinPackManifest {
  const raw = fs.readFileSync(manifestPath(packDir), "utf8");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${SKIN_MANIFEST_FILE} is not valid JSON`);
  }
  const manifest = parseSkinPackManifest(json);
  if (!manifest) {
    throw new Error(
      `${SKIN_MANIFEST_FILE} must declare { "id": "<a-z0-9 id>", "name": "<显示名>" } (id: 小写字母/数字/-/_，≤64 字符)`,
    );
  }
  return manifest;
}

/** 包清单 chrome 配色缓存（`id::accent` → 解析后值 / undefined）。install/delete 时清空。 */
const chromeCache = new Map<string, { color: string; symbolColor: string } | undefined>();

/** 皮肤包声明的原生窗控配色；未知包 / 未声明 / 非法 id 返回 undefined（走主题兜底）。
 *  accent 命中 `chromeByAccent` 时优先用它 —— 一个包多套底色时，深色变体用深海条、
 *  浅色变体用白条，不能都跟包级 `chrome`。 */
export function packChromeColors(
  userDataDir: string,
  id: string,
  accent = "",
): { color: string; symbolColor: string } | undefined {
  if (!isValidSkinPackId(id)) return undefined;
  const key = `${id}::${accent}`;
  if (!chromeCache.has(key)) {
    try {
      const manifest = readManifest(path.join(skinPacksRoot(userDataDir), id));
      chromeCache.set(key, manifest.chromeByAccent?.[accent] ?? manifest.chrome);
    } catch {
      chromeCache.set(key, undefined);
    }
  }
  return chromeCache.get(key);
}

/** 扫描安装根，返回合法皮肤包卡片（目录 mtime 作 rev）。非法目录跳过，不抛错。 */export function listSkinPacks(userDataDir: string): SkinPackCard[] {
  const root = skinPacksRoot(userDataDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const packs: SkinPackCard[] = [];
  // 自带包与自装包同居 userData，只有这里能区分：开箱就有、且启动流程会重置。
  const bundled = bundledSkinIds();
  // 已编译进应用的皮肤（glass 等）不再当包列出：旧版本装过它的机器，
  // userData 里还留着同一份 skin.css，不去重就会在设置页出现两张同名卡。
  const builtin = new Set(WORKBENCH_SKINS.filter((s) => !s.pending).map((s) => s.id));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (!fs.existsSync(manifestPath(dir))) continue;
    try {
      const manifest = readManifest(dir);
      if (manifest.id !== entry.name) continue; // 目录名必须与清单 id 一致
      if (builtin.has(manifest.id)) continue; // 内置皮肤：样式已随应用编译
      if (!fs.existsSync(path.join(dir, SKIN_STYLESHEET_FILE))) continue;
      packs.push({
        id: manifest.id,
        name: manifest.name,
        accents: manifest.accents,
        accentColors: manifest.accentColors,
        defaultAccent: manifest.defaultAccent,
        description: manifest.description,
        skeleton: manifest.skeleton,
        sidebarCollapse: manifest.sidebarCollapse,
        chrome: manifest.chrome,
        chromeByAccent: manifest.chromeByAccent,
        preview: manifest.preview,
        previewByBackground: manifest.previewByBackground,
        theme: manifest.theme,
        themeByAccent: manifest.themeByAccent,
        backgrounds: manifest.backgrounds ?? [],
        defaultBackground: manifest.defaultBackground,
        mascots: manifest.mascots ?? [],
        mascotPool: manifest.mascotPool ?? [],
        // rev = 目录 mtime + skin.json mtime + skin.css mtime：改文件内容不更新目录
        // mtime（Windows），三者只要漏一个，手改清单或样式后渲染层缓存（按 rev）
        // 不失效，界面就还是旧的。
        rev:
          fs.statSync(dir).mtimeMs +
          fs.statSync(manifestPath(dir)).mtimeMs +
          fs.statSync(path.join(dir, SKIN_STYLESHEET_FILE)).mtimeMs,
        bundled: bundled.has(manifest.id) || undefined,
      });
    } catch {
      /* 半包 / 损坏清单：扫描 fail-silent，安装路径才报错 */
    }
  }
  packs.sort((a, b) => a.id.localeCompare(b.id));
  return packs;
}

/** id → 目录。拒绝路径穿越：id 必须过 `isValidSkinPackId`。 */
function packDirOrThrow(userDataDir: string, id: string): string {
  if (!isValidSkinPackId(id)) throw new Error(`invalid skin pack id: ${id}`);
  return path.join(skinPacksRoot(userDataDir), id);
}

/** 读取某皮肤包的 skin.css 全文；包不存在或缺样式返回 null。 */
export function readSkinCss(userDataDir: string, id: string): string | null {
  const dir = packDirOrThrow(userDataDir, id);
  const cssPath = path.join(dir, SKIN_STYLESHEET_FILE);
  if (!fs.existsSync(cssPath)) return null;
  return fs.readFileSync(cssPath, "utf8");
}

/**
 * 读包声明的预览图，返回 data URL（渲染层 CSP 只放行 data:/blob: 图片）。
 * 无声明 / 文件缺失 / 超限 / 非法名返回 null —— UI 回落默认示意图，不报错。
 */
export function readSkinPreview(userDataDir: string, id: string, file?: string): string | null {
  const dir = packDirOrThrow(userDataDir, id);
  // 显式指定文件（按背景图的预览）：与 preview 同一套名校验，读包根目录图片。
  if (file !== undefined) {
    if (!isValidSkinPreviewName(file)) return null;
    return readPackImageDataUrl(dir, file);
  }
  let manifest: SkinPackManifest;
  try {
    manifest = readManifest(dir);
  } catch {
    return null;
  }
  if (!manifest.preview || !isValidSkinPreviewName(manifest.preview)) return null;
  return readPackImageDataUrl(dir, manifest.preview);
}

/**
 * 读包根目录里的一张背景图（清单 backgrounds 声明的文件名），返回 data URL。
 * 文件名 / 大小 / mime 校验与 preview 同一套；非法或缺文件返回 null（UI 静默回落）。
 */
export function readSkinBackground(userDataDir: string, id: string, file: string): string | null {
  if (!isValidSkinPreviewName(file)) return null;
  const dir = packDirOrThrow(userDataDir, id);
  return readPackImageDataUrl(dir, file);
}

/** 包根目录内图片相对路径（扁平名或多级子目录）→ data URL；缺文件 / 越界 / 超限 / 非法 mime 返回 null。 */
function readPackImageDataUrl(dir: string, file: string): string | null {
  const imgPath = path.resolve(dir, file);
  // 双保险：即使清单被手动改成带路径的名字，也不许离开包目录（含符号链接落地前的字面拼接）。
  const root = path.resolve(dir);
  if (imgPath !== root && !imgPath.startsWith(root + path.sep)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(imgPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > SKIN_PREVIEW_MAX_BYTES) return null;
  const ext = path.extname(imgPath).toLowerCase();
  const mime = SKIN_PREVIEW_MIME.get(ext);
  if (!mime) return null;
  const b64 = fs.readFileSync(imgPath).toString("base64");
  return `data:${mime};base64,${b64}`;
}

export interface SkinPackInstallResult {
  id: string;
  name: string;
  /** true = 覆盖了同名旧包。 */
  replaced: boolean;
}

/**
 * 解压用 tar。Windows 上显式取 System32 的 bsdtar：PATH 里若排着 Git 的 usr/bin/tar
 * （msys 版），它会把 `C:\...` 当远程主机名（"Cannot connect to C: resolve failed"）。
 */
function tarBinary(): string {
  if (process.platform === "win32") {
    const sys = process.env.SystemRoot ?? "C:\\Windows";
    const p = path.join(sys, "System32", "tar.exe");
    if (fs.existsSync(p)) return p;
  }
  return "tar";
}

/** 安装皮肤包（zip 或含 skin.json 的目录）。同 id = 原子替换。 */
export function installSkinPack(userDataDir: string, sourcePath: string): SkinPackInstallResult {
  const stat = fs.statSync(sourcePath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "laji-skin-"));
  try {
    let srcDir: string;
    if (stat.isDirectory()) {
      srcDir = fs.existsSync(manifestPath(sourcePath))
        ? sourcePath
        : (() => {
            throw new Error(`directory is missing ${SKIN_MANIFEST_FILE}: ${sourcePath}`);
          })();
    } else if (stat.isFile() && path.basename(sourcePath).toLowerCase().endsWith(".zip")) {
      execFileSync(tarBinary(), ["-xf", sourcePath, "-C", tmp], { stdio: "pipe", windowsHide: true });
      const extracted = findManifestRoot(tmp);
      if (!extracted) {
        throw new Error(`zip must contain ${SKIN_MANIFEST_FILE} at root or one level down`);
      }
      srcDir = extracted;
    } else {
      throw new Error("skin pack must be a .zip archive or a directory containing skin.json");
    }

    const manifest = readManifest(srcDir);
    const cssPath = path.join(srcDir, SKIN_STYLESHEET_FILE);
    if (!fs.existsSync(cssPath)) {
      throw new Error(`skin pack is missing ${SKIN_STYLESHEET_FILE}`);
    }

    const root = skinPacksRoot(userDataDir);
    fs.mkdirSync(root, { recursive: true });
    const dest = path.join(root, manifest.id);
    const replaced = fs.existsSync(dest);
    // 原子替换：先装到 <id>.incoming，再删旧换名。中途失败不会留下半新半旧的包。
    const incoming = `${dest}.incoming`;
    fs.rmSync(incoming, { recursive: true, force: true });
    try {
      fs.cpSync(srcDir, incoming, { recursive: true });
    } catch (e) {
      throw new Error(`failed to copy pack: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (replaced) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(incoming, dest);
    chromeCache.delete(manifest.id);
    return { id: manifest.id, name: manifest.name, replaced };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 删除皮肤包目录；返回剩余卡片。 */
export function deleteSkinPack(userDataDir: string, id: string): void {
  const dir = packDirOrThrow(userDataDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
  chromeCache.delete(id);
}

function findManifestRoot(dir: string): string | null {
  if (fs.existsSync(manifestPath(dir))) return dir;
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    if (fs.statSync(child).isDirectory() && fs.existsSync(manifestPath(child))) {
      return child;
    }
  }
  return null;
}
