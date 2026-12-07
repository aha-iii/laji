// 创造模式的「上传」：把用户机器上的参考图/视频/音频收进工作区 `素材/`。
//
// 为什么不直接把绝对路径交给生成：provider 只认 URL，本地绝对路径一出这台机器就失效，
// 而且工作区是可迁移的。所以选中的文件先复制进工作区，之后一律用工作区相对路径说话。
//
// 预览分两条路：mediaDataUrl 给生成请求用（provider 要 data URL），界面预览走
// laji-media:// 协议（见 main/studio-media-protocol.ts），大图和视频因此能直接播。

import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";

import type { StudioAccept, StudioAssetItem, StudioUploadItem } from "../shared/desktop-messages";

/** 素材在工作区里的固定落点，和 `产物/` 平级。 */
export const MEDIA_DIR = "素材";

/** 工作台自己出的片子落在这里（见 main/studio-generate.ts）。 */
export const OUTPUT_DIR = "产物";

/** data URL 预览的体积上限：超过就交给 laji-media:// 协议，不往 IPC 里塞大对象。 */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
};

export type StudioMediaKind = StudioUploadItem["kind"];
/** 收进工作区的素材；结构定义在 shared/desktop-messages，主进程与渲染层共用一份。 */
export type StudioMediaItem = StudioUploadItem;

/** 上传入口的类型筛选（定义在 shared/desktop-messages，和 IPC 契约共用一份）。 */
export type { StudioAccept };

/** 扩展名 → 类型。不认识的扩展名归 text，让调用方按「其他文件」处理。 */
export function mediaKindOf(file: string): StudioMediaKind {
  const mime = mediaMimeOf(file);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "text";
}

export function mediaMimeOf(file: string): string {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 文件对话框的筛选器。image / video / audio 用于「首帧」「参考视频」「配乐」这种
 * 只认一种媒体的入口；image-video 给视频节点用（首帧图和支持参考视频的模型都收），
 * pack 是「导入 / 更新项目包」这类只该选 zip 的入口，
 * all 追加「全部文件」兜底，剧本这类文本素材也能选。
 */
export function studioUploadFilters(accept: StudioAccept | undefined): { name: string; extensions: string[] }[] {
  const image = { name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif"] };
  const video = { name: "视频", extensions: ["mp4", "mov", "webm"] };
  const audio = { name: "音频", extensions: ["mp3", "wav", "m4a"] };
  const text = { name: "文本", extensions: ["txt", "md"] };
  switch (accept ?? "all") {
    case "image":
      return [image];
    case "video":
      return [video];
    case "audio":
      return [audio];
    case "image-video":
      return [image, video];
    case "pack":
      /* macOS 的文件对话框会把不在列表里的文件灰掉：这里要选的是 zip，
         就别把图片、视频摆在前面。（文件夹不受筛选器限制，照样能选。） */
      return [{ name: "项目包", extensions: ["zip"] }];
    default:
      return [image, video, audio, text, { name: "全部文件", extensions: ["*"] }];
  }
}

/**
 * 这份文件能不能进这个入口。Windows 的文件对话框可以手打文件名绕过筛选器，
 * 所以复制之后再判一次，把不匹配的丢进 failed 而不是悄悄塞进参考位。
 */
export function acceptsMediaKind(accept: StudioAccept | undefined, kind: StudioMediaKind): boolean {
  if (accept === undefined || accept === "all") return true;
  /* 项目包先被 isPackSource 截走，走到这里的 zip 也不该被复制成一张附件。 */
  if (accept === "pack") return false;
  if (accept === "image-video") return kind === "image" || kind === "video";
  return accept === kind;
}

const ACCEPT_LABEL: Record<StudioAccept, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  "image-video": "图片或视频",
  pack: "项目包",
  all: "文件",
};

/** 原文件名里的路径分隔符、控制字符和 Windows 保留字符都不能进工作区。 */
function safeName(file: string): string {
  const base = path.basename(file);
  const cleaned = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned === "" ? "upload" : cleaned;
}

/**
 * 素材落在哪一层。
 *
 * 工作区是所有短剧共用的，不按剧分开的话，两部剧的「封面.png」就是同一个文件。
 * 传了 dramaDir（名称-id）就再往下沉一层：`素材/最后一班地铁-lq3f9k/…`；
 * 没传（首页、还没进剧的入口）退回老行为，直接落 `素材/`。
 */
function mediaRootRel(dramaDir: string | undefined): string {
  return dramaDir === undefined || dramaDir.trim() === ""
    ? MEDIA_DIR
    : MEDIA_DIR + "/" + safeName(dramaDir);
}

/** 重名时追加 -2、-3，而不是覆盖用户上一次的参考。 */
async function uniqueTarget(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = i === 1 ? name : stem + "-" + String(i) + ext;
    const abs = path.join(dir, candidate);
    let exists = true;
    try {
      await stat(abs);
    } catch {
      exists = false;
    }
    if (!exists) return abs;
  }
  return path.join(dir, stem + "-" + Date.now().toString(36) + ext);
}

/**
 * 读一份工作区文件当 data URL，给 provider 用；读不到、越界或太大都回 null。
 *
 * 前缀的形态;base64,<body>。分号少一个，浏览器和 provider
 * 都解不出来，界面表现就是一张破图。
 */
export async function mediaDataUrl(workspace: string, rel: string): Promise<string | null> {
  const root = path.resolve(workspace);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  try {
    const info = await stat(abs);
    if (!info.isFile() || info.size > PREVIEW_MAX_BYTES) return null;
    const body = await readFile(abs);
    const head = "data:" + mediaMimeOf(abs) + ";base64,";
    return head + body.toString("base64");
  } catch {
    return null;
  }
}

/**
 * 把用户选中的绝对路径复制进 `素材/`。
 *
 * 单个文件失败不影响其他文件：返回成功的那部分，failed 里带原因，界面可以逐条说。
 */
export async function importStudioMedia(
  workspace: string,
  files: readonly string[],
  accept?: StudioAccept,
  dramaDir?: string,
): Promise<{ items: StudioMediaItem[]; failed: { path: string; error: string }[] }> {
  const rootRel = mediaRootRel(dramaDir);
  const dir = path.join(workspace, ...rootRel.split("/"));
  await mkdir(dir, { recursive: true });
  const items: StudioMediaItem[] = [];
  const failed: { path: string; error: string }[] = [];

  for (const file of files) {
    try {
      const info = await stat(file);
      if (!info.isFile()) {
        failed.push({ path: file, error: "不是文件" });
        continue;
      }
      const kind = mediaKindOf(file);
      if (!acceptsMediaKind(accept, kind)) {
        failed.push({ path: file, error: "这里只收" + (ACCEPT_LABEL[accept ?? "all"] ?? "图片、视频、音频或文本") });
        continue;
      }
      const name = safeName(file);
      const abs = await uniqueTarget(dir, name);
      await copyFile(file, abs);
      const rel = rootRel + "/" + path.basename(abs);
      items.push({ rel, name, kind, bytes: info.size });
    } catch (e) {
      failed.push({ path: file, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { items, failed };
}

/** 一次粘贴 / 拖放最多收几个：再多基本是拖错了目录。 */
const BLOB_MAX_COUNT = 12;
/** 单个素材的字节上限：再大就只该进资产页，不该被当成参考读进内存。 */
const BLOB_MAX_BYTES = 200 * 1024 * 1024;

/**
 * 粘贴、拖放进来的文件：没有磁盘路径，只有字节。
 *
 * 和 `importStudioMedia` 走同一个落点（`素材/`），只是写字节而不是复制文件；
 * 文件名沿用界面给的，重名照样追加 -2，不覆盖上一次的素材。
 */
export async function importStudioBlobs(
  workspace: string,
  blobs: readonly { name: string; dataBase64: string }[],
  accept?: StudioAccept,
  dramaDir?: string,
): Promise<{ items: StudioMediaItem[]; failed: { path: string; error: string }[] }> {
  const rootRel = mediaRootRel(dramaDir);
  const dir = path.join(workspace, ...rootRel.split("/"));
  await mkdir(dir, { recursive: true });
  const items: StudioMediaItem[] = [];
  const failed: { path: string; error: string }[] = [];

  for (const blob of blobs.slice(0, BLOB_MAX_COUNT)) {
    const rawName = typeof blob?.name === "string" ? blob.name : "";
    try {
      const raw = typeof blob?.dataBase64 === "string" ? blob.dataBase64 : "";
      const body = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
      const buf = Buffer.from(body, "base64");
      if (buf.byteLength === 0) {
        failed.push({ path: rawName, error: "文件是空的" });
        continue;
      }
      if (buf.byteLength > BLOB_MAX_BYTES) {
        failed.push({ path: rawName, error: "文件太大（单个上限 200MB）" });
        continue;
      }
      const name = safeName(rawName);
      const kind = mediaKindOf(name);
      if (!acceptsMediaKind(accept, kind)) {
        failed.push({ path: rawName, error: "这里只收" + (ACCEPT_LABEL[accept ?? "all"] ?? "图片、视频、音频或文本") });
        continue;
      }
      const abs = await uniqueTarget(dir, name);
      await writeFile(abs, buf);
      const base = path.basename(abs);
      items.push({ rel: rootRel + "/" + base, name: base, kind, bytes: buf.byteLength });
    } catch (e) {
      failed.push({ path: rawName, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { items, failed };
}

/** 资产页一次最多列这么多条：再多也没人翻，还拖慢一次 IPC。 */
const ASSET_LIST_LIMIT = 600;

/** 资产页不列文本类素材：没有画面，排进去只会把缩略图网格冲稀。 */

/**
 * 递归收集一个目录下的媒体文件（工作区相对路径 + 体积 + 修改时间）。
 *
 * 读不到就回空数组：`产物/` 在一次生成之前根本不存在，那不是错误。
 */
async function walkAssets(
  root: string,
  relDir: string,
  source: StudioAssetItem["source"],
  out: StudioAssetItem[],
  opts?: { flat?: boolean },
): Promise<void> {
  if (out.length >= ASSET_LIST_LIMIT) return;
  let entries: Dirent[];
  try {
    entries = await readdir(path.join(root, relDir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= ASSET_LIST_LIMIT) return;
    if (entry.name.startsWith(".")) continue;
    const rel = relDir + "/" + entry.name;
    if (entry.isDirectory()) {
      /* flat：只看这一层。扫旧根目录时用——再往下走就进了别的剧的目录。 */
      if (opts?.flat === true) continue;
      await walkAssets(root, rel, source, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const kind = mediaKindOf(entry.name);
    if (kind !== "image" && kind !== "video" && kind !== "audio") continue;
    try {
      const info = await stat(path.join(root, rel));
      out.push({ rel, name: entry.name, kind, bytes: info.size, mtimeMs: info.mtimeMs, source });
    } catch {
      // 列完就被删掉的文件：跳过，不让一条残影炸掉整页。
    }
  }
}

/**
 * 资产页的数据源：用户传进来的（`素材/`）和工作台自己出的（`产物/`）。
 *
 * 只认磁盘上的真文件 —— 界面上的历史记录可能被清、工作区可能刚被换过，
 * 按目录扫才是「我到底有什么」的唯一答案。新的排前面。
 */
export async function listStudioAssets(workspace: string, dramaDir?: string): Promise<StudioAssetItem[]> {
  const root = path.resolve(workspace);
  const out: StudioAssetItem[] = [];
  /* 资产页只列当前这一部的东西：别的剧的图不该混进来。没指定剧时照旧扫全库。 */
  const scope = dramaDir === undefined || dramaDir.trim() === "" ? "" : "/" + safeName(dramaDir);
  await walkAssets(root, MEDIA_DIR + scope, "upload", out);
  await walkAssets(root, OUTPUT_DIR + scope, "output", out);
  if (scope !== "") {
    /* 按剧分目录之前传的素材平铺在 `素材/` 根上，没有剧归属可查。
       这一层也列出来，但不能递归：往里走就是别的剧的目录。 */
    await walkAssets(root, MEDIA_DIR, "upload", out, { flat: true });
    await walkAssets(root, OUTPUT_DIR, "output", out, { flat: true });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

// 路径 ↔ URL 的规则与渲染层共用一份（shared/studio-media-path.ts），这里只做再导出。
export { studioMediaUrl, relFromMediaUrl } from "../shared/studio-media-path";
