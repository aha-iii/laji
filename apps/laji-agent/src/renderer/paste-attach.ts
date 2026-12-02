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
function droppedFilePath(file: File): string {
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
export async function savePasteAttachments(
  files: File[],
  origin: AttachOrigin = "drop",
): Promise<{ paths: string[]; directories: string[] }> {
  const paths: string[] = [];
  const directories: string[] = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index]!;
    const mimeType = file.type || "application/octet-stream";
    // 剪贴板截图的 `file.name` 永远是 `image.png`，用它就是靠去重堆号（image-102.png）。
    const name = isGenericPasteName(file.name) ? defaultPasteName(mimeType, index) : file.name;
    const sourcePath = (file as File & { path?: string }).path || droppedFilePath(file);
    // 有路径就先让主进程直接复制：不进 IPC、不受字节上限约束，拖入的大文件都走这条。
    if (sourcePath !== "") {
      try {
        const saved = await invoke("files:savePaste", {
          items: [{ name, mimeType, dataBase64: "", sourcePath }],
        });
        const dropped = saved.directories[0];
        if (dropped !== undefined) {
          if (!directories.includes(dropped)) directories.push(dropped);
          continue;
        }
        const item = saved.items[0];
        if (item) {
          paths.push(item.path);
          continue;
        }
      } catch (e) {
        // 企业微信这类应用拷出来的图片 / 视频卡片带的是读不到的临时或虚拟路径。
        // 粘贴时这不是错误：字节才是真实内容，继续走下面的字节通路。
        if (origin !== "paste" || !errorText(e).includes(UNREADABLE_PATH)) throw e;
      }
    }
    if (file.size <= PASTE_SINGLE_SHOT_MAX) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const saved = await invoke("files:savePaste", {
        items: [{ name, mimeType, dataBase64: toBase64(bytes), sourcePath: "" }],
      });
      const item = saved.items[0];
      if (item) paths.push(item.path);
      continue;
    }
    paths.push(await uploadPasteInChunks(file, name, mimeType));
  }
  return { paths, directories };
}
