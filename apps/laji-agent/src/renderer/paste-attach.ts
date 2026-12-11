import { defaultPasteName } from "@nerve-ext/webview/paste-attach";

import { isGenericPasteName } from "../shared/paste-name";
import { invoke } from "./bridge";

/** 与主进程 `PASTE_MAX_BYTES` 一致：不超过它的文件一次 IPC 送完就够。 */
const PASTE_SINGLE_SHOT_MAX = 15 * 1024 * 1024;
/** 分块大小：base64 后约 5.4MB，单次 IPC 不再随文件大小线性膨胀。 */
const PASTE_CHUNK_BYTES = 4 * 1024 * 1024;
/** 主进程“路径读不到”的报错片段（见 `WorkspaceFiles.savePaste`）。 */
const UNREADABLE_PATH = "not a readable file";

/** 附件从哪条路来的：拖入的文件有真实路径，剪贴板里的「文件」常常只有虚拟/临时路径。 */
export type AttachOrigin = "paste" | "drop";

function toBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

/**
 * 拖入文件的绝对路径。
 *
 * Electron 32 起 `File.path` 被移除，只能通过 preload 的 `webUtils.getPathForFile` 取回；
 * 取不到时返回空串，调用方回退到字节传输（粘贴、浏览器宿主都是这种情况）。
 */
export function droppedFilePath(file: File): string {
  const bridgePath = window.nerve?.getPathForFile;
  if (typeof bridgePath !== "function") return "";
  try {
    return bridgePath(file);
  } catch {
    return "";
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 这份字节读不出来。
 *
 * Chromium 给的文件对象可能只是「指向某个文件的引用」：来源应用（企业微信、微信、
 * 浏览器下载条）交给我们的是临时路径，复制动作一结束文件就没了，读的时候才炸成
 * `NotReadableError`（"The requested file could not be read, typically due to
 * permission problems..."）。它和「路径复制失败」是同一件事的两条通路。
 */
function isUnreadableBlobError(e: unknown): boolean {
  if (e instanceof Error && (e.name === "NotReadableError" || e.name === "NotFoundError")) return true;
  return /could not be read|NotReadableError|NotFoundError/i.test(errorText(e));
}

/**
 * 最后一条路：字节也没了的时候，问系统粘贴板要位图。
 *
 * 企业微信截图拷出来时粘贴板上往往同时还有 PNG/TIFF，只是那个临时文件先没了。
 * 主进程用 `clipboard.readImage()` 直接落盘，这条路不走文件系统。
 */
async function clipboardImageFallback(): Promise<{ path: string } | { reason: string }> {
  try {
    const saved = await invoke("files:saveClipboardImage", {});
    const path = saved?.path;
    return path ? { path } : { reason: "main process returned no file" };
  } catch (e) {
    // 失败原因要能回传到提示里：这条路静默返回 null 时，现场就只剩一句「读不到」。
    return { reason: errorText(e) };
  }
}

function unreadableAttachmentMessage(name: string, reason?: string): string {
  const base = `读不到「${name}」的内容：来源应用给的是临时或虚拟文件路径，那个文件已经不在了。先把它另存到磁盘再拖进来，或重新截图后直接粘贴。`;
  return reason === undefined ? base : `${base}（剪贴板兜底也没拿到图：${reason}）`;
}

/** 造一个和 Chromium 读 blob 失败同形的错：空文件 / 无内容在调用方看来就是「读不到」。 */
function unreadableBlob(): Error {
  const error = new Error("the pasted file has no readable content");
  error.name = "NotReadableError";
  return error;
}

/**
 * 大文件粘贴：主进程开临时文件，这里按块追加，收尾时由主进程改名进 `.laji/paste/`。
 * 一次性 base64 会让整份内容在渲染层与主进程各驻留一份，企业微信会话里拷出来的
 * 图片 / 视频轻易就是几百 MB，只能分块。
 */
async function uploadPasteInChunks(file: File, name: string, mimeType: string): Promise<string> {
  const { uploadId } = await invoke("files:beginPasteUpload", { name, mimeType });
  try {
    for (let offset = 0; offset < file.size; offset += PASTE_CHUNK_BYTES) {
      const slice = file.slice(offset, Math.min(offset + PASTE_CHUNK_BYTES, file.size));
      const bytes = new Uint8Array(await slice.arrayBuffer());
      await invoke("files:appendPasteUpload", { uploadId, dataBase64: toBase64(bytes) });
    }
    const saved = await invoke("files:finishPasteUpload", { uploadId });
    return saved.path;
  } catch (e) {
    await invoke("files:abortPasteUpload", { uploadId }).catch(() => {});
    throw e;
  }
}

/** Save clipboard / dropped files via the main process; returns workspace-relative paths.
 *  拖入的文件夹以绝对路径出现在 `directories` 里（不是附件）：由调用方问一句
 *  「引用为只读目录」还是「开成工作区」，默认不再直接切走当前会话。 */
function mimeTypeForPath(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const known: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    tif: "image/tiff",
    tiff: "image/tiff",
    svg: "image/svg+xml",
    heic: "image/heic",
    mp4: "video/mp4",
    mov: "video/quicktime",
  };
  return known[ext] ?? "application/octet-stream";
}

function fileBaseName(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  return name.trim();
}

/** Save clipboard / dropped files via the main process; returns workspace-relative paths.
 *  拖入的文件夹以绝对路径出现在 `directories` 里（不是附件）：由调用方问一句
 *  「引用为只读目录」还是「开成工作区」，默认不再直接切走当前会话。
 *  `extraPaths` 是「没有 `File` 对象的本地路径」：从聊天窗口拖图时 Chromium 只给
 *  `file://`，这种负载只能把路径交给主进程去复制。它们先于 `files` 落盘。
 *
 *  `paths` 按 `extraPaths → files` 顺序排列，**失败的位置是空串占位**：调用方既能用
 *  下标把本地预览图对到对应的 `File` 上，又能过滤空串拿到真正落盘的附件。
 *  一张图读不到不会拖垮整批，失败原因全部放进 `failures`。 */
export async function savePasteAttachments(
  files: File[],
  extraPaths: readonly string[] = [],
  origin: "paste" | "drop" = "drop",
): Promise<{ paths: string[]; directories: string[]; failures: string[] }> {
  const directories: string[] = [];
  const failures: string[] = [];
  // 来源应用（企业微信 / 微信）在拖放结束那一刻就删临时文件，拖得越多删得越快。
  // 所以这里不等任何 IPC：先把每一张的字节并行抓下来，与路径复制同时进行，
  // 抢不到的再退到剪贴板位图。串行 `await` 一次往返，就足够让第二张变成「读不到」。
  const prefetched: Promise<Uint8Array | null>[] = files.map((file) => {
    if (file.size > PASTE_SINGLE_SHOT_MAX) return Promise.resolve(null);
    return file.arrayBuffer().then(
      (buffer) => {
        const bytes = new Uint8Array(buffer);
        return bytes.length > 0 ? bytes : null;
      },
      () => null,
    );
  });
  // 系统剪贴板一次只有一张位图：整批最多用它救一次，否则同一张图会顶替成好几个附件。
  let clipboardPromise: ReturnType<typeof clipboardImageFallback> | null = null;
  let clipboardApplied = false;
  const rescueFromClipboard = async (name: string): Promise<string> => {
    // 拖入不走这条路：拖拽不会把文件写进剪贴板，拿到的十有八九是上一次复制的那张图，
    // 挂上就是一个内容错的附件（名字还会变成 `clipboard-3.png`）。粘贴才是同一张图。
    if (origin !== "paste") {
      failures.push(unreadableAttachmentMessage(name));
      return "";
    }
    clipboardPromise ??= clipboardImageFallback();
    const rescued = await clipboardPromise;
    // 并行下两个失败项会等同一个 promise：位图只能用一次，后来者报读不到。
    if (!clipboardApplied && rescued !== null && "path" in rescued) {
      clipboardApplied = true;
      return rescued.path;
    }
    const reason = rescued !== null && "reason" in rescued ? rescued.reason : undefined;
    failures.push(unreadableAttachmentMessage(name, reason));
    return "";
  };
  /** 路径直传：不进 IPC 的字节，也不受上限约束，拖入的大文件都走这条。
   *  返回 `null` = 路径读不到（还没放弃，可以试字节），`""` = 不当附件。 */
  const copyByPath = async (name: string, mimeType: string, sourcePath: string): Promise<string | null> => {
    try {
      const saved = await invoke("files:savePaste", {
        items: [{ name, mimeType, dataBase64: "", sourcePath }],
      });
      const dropped = saved.directories[0];
      if (dropped !== undefined) {
        if (!directories.includes(dropped)) directories.push(dropped);
        return "";
      }
      return saved.items[0]?.path ?? null;
    } catch (e) {
      if (errorText(e).includes(UNREADABLE_PATH)) return null;
      failures.push(errorText(e));
      return "";
    }
  };
  const saveByPath = async (sourcePath: string, index: number): Promise<string> => {
    const mimeType = mimeTypeForPath(sourcePath);
    const name = fileBaseName(sourcePath) || defaultPasteName(mimeType, index);
    const copied = await copyByPath(name, mimeType, sourcePath);
    return copied ?? rescueFromClipboard(name);
  };
  const saveOneFile = async (file: File, index: number): Promise<string> => {
    const mimeType = file.type || "application/octet-stream";
    // 剪贴板截图的 `file.name` 永远是 `image.png`，用它就是靠去重堆号（image-102.png）。
    const name = isGenericPasteName(file.name) ? defaultPasteName(mimeType, index) : file.name;
    const sourcePath = (file as File & { path?: string }).path || droppedFilePath(file);
    if (sourcePath !== "") {
      const copied = await copyByPath(name, mimeType, sourcePath);
      if (copied !== null) return copied;
    }
    try {
      const prefetchedBytes = await prefetched[index];
      if (prefetchedBytes) {
        const saved = await invoke("files:savePaste", {
          items: [{ name, mimeType, dataBase64: toBase64(prefetchedBytes), sourcePath: "" }],
        });
        return saved.items[0]?.path ?? "";
      }
      if (file.size <= PASTE_SINGLE_SHOT_MAX) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        // 虚拟文件常常「存在但空」：写进去就是一个 0 字节的坏附件，当读不到处理。
        if (bytes.length === 0) throw unreadableBlob();
        const saved = await invoke("files:savePaste", {
          items: [{ name, mimeType, dataBase64: toBase64(bytes), sourcePath: "" }],
        });
        return saved.items[0]?.path ?? "";
      }
      return await uploadPasteInChunks(file, name, mimeType);
    } catch (e) {
      // 字节也没了（临时文件已删）：系统粘贴板上的位图是最后一条能救回来的路。
      // 拖入时贴板上那张图可能已不是同一张，所以名字保持 `clipboard.*`，用户一眼能看出。
      if (!isUnreadableBlobError(e) && !errorText(e).includes(UNREADABLE_PATH)) {
        failures.push(errorText(e));
        return "";
      }
      return rescueFromClipboard(name);
    }
  };

  // 整批并行：N 条 IPC 同时发出，主进程同时开拷，不让后一张排在前一张后面干等。
  const slots: Promise<string>[] = [];
  for (let index = 0; index < extraPaths.length; index++) slots.push(saveByPath(extraPaths[index]!, index));
  for (let index = 0; index < files.length; index++) slots.push(saveOneFile(files[index]!, index));
  const paths = await Promise.all(slots);
  return { paths, directories, failures };
}
