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
    if (type === "Files") return true;
  }
  return false;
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
 * 如 `image-5.png`），粘贴端直接插入就多出一行文字。图片卡片的可见文件名与 `alt` 同字，
 * 一并被这层筛掉。
 */
export function stripImageAltLines(text: string, html: string): string {
  if (!text || !html) return text;
  const names = new Set<string>();
  const re = /<img[^>]*\balt\s*=\s*["']([^"']+)["']/gi;
  let m = re.exec(html);
  while (m) {
    const name = m[1]?.trim();
    if (name) names.add(name);
    m = re.exec(html);
  }
  if (names.size === 0) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => !names.has(line.trim()))
    .join("\n")
    .replace(/^\n+/, "");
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
