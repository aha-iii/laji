import { isImagePath } from "@laji/client-core/shared/prompt";
import { escapeHtml } from "./code-highlight";
import { workspaceDraftScope } from "./composer-drafts";

/**
 * 拖动过程中能否接收文件。
 *
 * `dragenter` / `dragover` 阶段的 `dataTransfer` 处于保护模式：`files` 恒为空、
 * `getAsFile()` 返回 null，只有 `types` 可读。用 `dataTransferFiles` 判空会让
 * 处理器提前返回、不调 `preventDefault()`，浏览器因此从不派发 `drop` ——
 * 表现为「拖文件进来没反应」。
 */
export function dataTransferHasFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  for (const type of Array.from(data.types)) {
    if (type === "Files" || type === "text/uri-list") return true;
  }
  return false;
}

function safeGetData(data: DataTransfer, type: string): string {
  try {
    return data.getData(type) ?? "";
  } catch {
    return "";
  }
}

/** `file:///Users/a/企业微信截图.png` → 绝对路径；非本地文件地址给空串。 */
function fileUrlToPath(url: string): string {
  if (!/^file:\/\//i.test(url)) return "";
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "" && parsed.hostname !== "localhost") return "";
    const path = decodeURIComponent(parsed.pathname);
    // `file:///C:/x` 在 Windows 上要还原成 `C:/x`。
    return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
  } catch {
    return "";
  }
}

function htmlImageSrcs(html: string): string[] {
  if (!html) return [];
  const out: string[] = [];
  const re = /<img[^>]+src\s*=\s*["']([^"']+)["']/gi;
  let m = re.exec(html);
  while (m) {
    const url = m[1];
    if (url && !out.includes(url)) out.push(url);
    m = re.exec(html);
  }
  return out;
}

/**
 * 拖入的本地文件路径。
 *
 * 从聊天窗口（企业微信、微信）把图片拖出来时，Chromium 往往不提供 `Files`，
 * 只给一条 `text/uri-list`（`file:///var/folders/.../tmp.png`）或者带 `<img>` 的 HTML。
 * 这类负载拿不到 `File` 对象，只能把路径交回主进程去复制。
 */
export function dataTransferFilePaths(data: DataTransfer | null): string[] {
  if (!data) return [];
  const out: string[] = [];
  const push = (url: string) => {
    const path = fileUrlToPath(url.trim());
    if (path !== "" && !out.includes(path)) out.push(path);
  };
  for (const line of safeGetData(data, "text/uri-list").split(/\r?\n/)) {
    const url = line.trim();
    if (url === "" || url.startsWith("#")) continue;
    push(url);
  }
  for (const src of htmlImageSrcs(safeGetData(data, "text/html"))) push(src);
  return out;
}

/** Collect file/image entries from clipboard or drag-and-drop `DataTransfer`. */
export function dataTransferFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  if (data.files?.length) {
    for (let i = 0; i < data.files.length; i++) {
      const f = data.files.item(i);
      if (f) out.push(f);
    }
  }
  if (out.length === 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (!item || item.kind !== "file") continue;
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  return out;
}

/**
 * 拖入的文件，包括「promise 文件」。
 *
 * 从外部应用（企业微信、微信、访达）拖入时，`data.files` 常常只交出第一张，
 * 其余的要在 `DataTransferItem.getAsFileSystemHandle()` 兑现之后才有数据。
 * 这必须在 `drop` 的同一 tick 里发起（用户手势一旦结束，句柄就拿不到了），
 * 所以调用方要同步拿到返回值再 await。
 */
export function dataTransferFilesSettled(
  data: DataTransfer | null,
  immediate: File[] = dataTransferFiles(data),
): Promise<File[]> {
  const items = data?.items ? Array.from(data.items).filter((item) => item.kind === "file") : [];
  // 0 字节的占位（外部应用还没把数据交出来）也算「没给全」，要再问一次句柄。
  const incomplete = immediate.length === 0 || immediate.some((file) => file.size === 0);
  if (items.length === 0 || (!incomplete && immediate.length >= items.length)) {
    return Promise.resolve(immediate);
  }
  const pending = items.map(async (item) => {
    const withHandle = item as DataTransferItem & {
      getAsFileSystemHandle?: () => Promise<FileSystemFileHandle | null>;
    };
    try {
      const handle = await withHandle.getAsFileSystemHandle?.();
      if (!handle) return null;
      return await handle.getFile();
    } catch {
      return null;
    }
  });
  return Promise.all(pending).then((settled) => {
    const out = [...immediate];
    const indexByName = new Map<string, number>();
    out.forEach((file, index) => indexByName.set(file.name, index));
    for (const file of settled) {
      if (!file) continue;
      const at = indexByName.get(file.name);
      if (at !== undefined) {
        // 同名位子上的空占位被真实数据替掉，不另外多挂一份。
        if (out[at]!.size === 0 || out[at]!.size === file.size) out[at] = file;
        continue;
      }
      indexByName.set(file.name, out.length);
      out.push(file);
    }
    return out;
  });
}

/**
 * 从 `text/html` 剪贴板负载里取出全部内联图片（`data:` URL），按出现顺序、去重。
 * 「复制整轮提问」把多张图挂在 HTML 上（系统剪贴板的图片槽位一次只放得下一张），粘贴端靠它还原。
 */
export function htmlDataImageUrls(html: string): string[] {
  if (!html) return [];
  const out: string[] = [];
  const re = /<img[^>]+src\s*=\s*["'](data:image\/[^"']+)["']/gi;
  let m = re.exec(html);
  while (m) {
    const url = m[1];
    if (url && !out.includes(url)) out.push(url);
    m = re.exec(html);
  }
  return out;
}

/**
 * 从 `text/html` 负载里还原纯文本：剪贴板的 `text/plain` 视图在混合写入时可能整个丢失，
 * 此时正文只能从 HTML 里取回，否则粘贴会表现为「只有图片」。
 */
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of Array.from(doc.querySelectorAll("br"))) el.replaceWith("\n");
  for (const el of Array.from(doc.querySelectorAll("p, div, li"))) el.after("\n");
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 删掉浏览器为 `<img>` 写进 `text/plain` 的文件名行。
 * 复制含图片卡片的选区时，剪贴板的纯文本视图会带上图片的 `alt`（也就是附件文件名，
 * 如 `image-5.png`）；从网页 / 文档（语雀、Notion 这类）粘贴时，`text/plain` 里还会多出
 * 远程图片地址的最后一段——语雀的图片文件名就是这样一整行 `1623318234328-058ed9d8-….png`。
 * 这些行跟着正文一起塞进提问，就会变成一串找不到文件的「附件」（引擎侧把纯文本里
 * 形如 `x.png` 的 token 当图片路径）。图片卡片的可见文件名与 `alt` 同字，一并被这层筛掉。
 */
export function stripImageAltLines(text: string, html: string): string {
  if (!text || !html) return text;
  const names = imageFileNamesFromHtml(html);
  if (names.size === 0) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => !names.has(line.trim()))
    .join("\n")
    .replace(/^\n+/, "");
}

/** HTML 里每张图可能留在纯文本视图上的文件名：`alt` 属性 + 远程地址的最后一段。 */
export function imageFileNamesFromHtml(html: string): Set<string> {
  const names = new Set<string>();
  if (!html) return names;
  const alt = /<img[^>]*\balt\s*=\s*["']([^"']+)["']/gi;
  let m = alt.exec(html);
  while (m) {
    const name = m[1]?.trim();
    if (name) names.add(name);
    m = alt.exec(html);
  }
  const src = /<img[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  m = src.exec(html);
  while (m) {
    const name = fileNameFromUrl(m[1] ?? "");
    if (name) names.add(name);
    m = src.exec(html);
  }
  return names;
}

/** URL 最后一段（去掉 query / 锚点）；解不出文件名时返回空串。 */
function fileNameFromUrl(url: string): string {
  const path = url.split(/[?#]/)[0] ?? "";
  const seg = path.slice(path.lastIndexOf("/") + 1);
  if (seg === "") return "";
  try {
    return decodeURIComponent(seg).trim();
  } catch {
    return seg.trim();
  }
}

/**
 * 把缩略图 `<img>` 还原成 `data:` URL。预览可能是 `data:`（读盘结果）或 `blob:`（刚粘贴、
 * 还没回读）；而粘贴端只认 `data:`，后者用 canvas 同步栅格化。
 */
export function imageDataUrlFromElement(img: Element | null): string | null {
  if (!(img instanceof HTMLImageElement)) return null;
  const src = img.currentSrc || img.src;
  if (src.startsWith("data:image/")) return src;
  if (src === "") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    if (canvas.width === 0 || canvas.height === 0) return null;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

/** Fallback filename when the clipboard item has no name (typical for screenshots). */
export function defaultPasteName(mimeType: string, index: number): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const suffix = index > 0 ? `-${index + 1}` : "";
  if (mimeType.startsWith("image/")) {
    const sub = mimeType.slice("image/".length).split("+")[0] ?? "png";
    const ext = sub === "jpeg" ? "jpg" : sub;
    return `paste-${ts}${suffix}.${ext}`;
  }
  return `paste-${ts}${suffix}.bin`;
}
interface AttachmentClipboard {
  scope: string;
  body: string;
  paths: string[];
}

/** Convert an absolute path inside this workspace, or an existing relative reference. */
export function workspaceAttachmentPath(path: string, workspaceRoot: string): string | null {
  const root = workspaceRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!workspaceRoot.trim()) return null;
  let relative = path.replace(/\\/g, "/");
  if (/^(?:\/|[a-z]:)/i.test(relative)) {
    const windows = /^(?:[a-z]:|\/\/)/i.test(root);
    const prefix = `${root}/`;
    const inside = windows ? relative.toLowerCase().startsWith(prefix.toLowerCase()) : relative.startsWith(prefix);
    if (!inside) return null;
    relative = relative.slice(prefix.length);
  }
  relative = relative.replace(/^(?:\.\/)+/, "");
  if (/[:\x00-\x1f]/.test(relative) || relative.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return relative;
}

/** Keep readable text for other apps and workspace-bound attachment references for Laji. */
export function buildAttachmentClipboard(
  body: string,
  paths: readonly string[],
  imageUrls: readonly string[],
  workspaceRoot?: string | null,
): { text: string; html: string } {
  const listed = paths.filter((path) => imageUrls.length === 0 || !isImagePath(path));
  const text = [body, listed.join("\n")].filter(Boolean).join("\n\n");
  const content = text ? `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>` : "";
  const images = imageUrls.map((url) => `<img src="${escapeHtml(url)}">`).join("");
  const references = workspaceRoot ? paths.flatMap((path) => workspaceAttachmentPath(path, workspaceRoot) ?? []) : [];
  if (!workspaceRoot || references.length === 0) return { text, html: content + images };
  const payload = encodeURIComponent(JSON.stringify({ scope: workspaceDraftScope(workspaceRoot), body, paths: references }));
  return { text, html: `<div data-laji-attachments="${payload}">${content}${images}</div>` };
}

export function readAttachmentClipboard(html: string): AttachmentClipboard | null {
  const encoded = html.match(/\bdata-laji-attachments\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!encoded) return null;
  try {
    const payload = JSON.parse(decodeURIComponent(encoded)) as AttachmentClipboard | null;
    return payload && typeof payload.scope === "string" && typeof payload.body === "string" &&
      Array.isArray(payload.paths) && payload.paths.every((path) => typeof path === "string") ? payload : null;
  } catch {
    return null;
  }
}

/** Older copies carry only paths. Limit detection to a paste made entirely of file paths. */
export function pastedWorkspaceAttachmentPaths(text: string, workspaceRoot: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const path = line.trim();
    if (!path) continue;
    const relative = workspaceAttachmentPath(path, workspaceRoot);
    if (!relative || (!relative.startsWith(".laji/paste/") && !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path))) return [];
    paths.push(relative);
  }
  return [...new Set(paths)];
}
