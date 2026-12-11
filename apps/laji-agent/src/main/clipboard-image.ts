import { clipboard, nativeImage } from "electron";

/**
 * 可以直接当附件用的图片格式，优先级从高到低。
 *
 * 粘贴板上常常同时挂着好几种表示（macOS 上常见 `image/png` + `image/tiff`），
 * 优先取浏览器能直接显示的，`nativeImage` 解不了的（TIFF）宁可不取。
 */
const PREFERRED_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** 浏览器 / 模型侧不直接吃 TIFF，拿到字节后用 `nativeImage` 转成 PNG（macOS 截图工具常给这一种）。 */
const CONVERT_TYPES = ["image/tiff", "image/tif", "image/bmp"] as const;

/** macOS 上部分来源（含 `osclipboard` 透传项）给的是 UTI 而不是 MIME。 */
const UTI_TO_MIME: Record<string, string> = {
  "public.png": "image/png",
  "public.jpeg": "image/jpeg",
  "public.tiff": "image/tiff",
  "public.heic": "image/heic",
  "com.compuserve.gif": "image/gif",
  "dyn.ah62d4rv4gu8y6y4": "image/png",
};

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/tiff": ".png",
  "image/bmp": ".png",
};

/** 把剪贴板报的类型名归一成 MIME：UTI 取别名表，其余原样。 */
function normalizeType(type: string): string {
  const trimmed = type.trim().toLowerCase();
  return UTI_TO_MIME[trimmed] ?? trimmed;
}

/** 这一段表示能不能当图片用：能直存的优先，需转换的其次。 */
function pickImageType(types: readonly string[]): { type: string; convert: boolean } | null {
  const normalized = types.map((type) => ({ raw: type, mime: normalizeType(type) }));
  for (const mime of PREFERRED_TYPES) {
    const hit = normalized.find((entry) => entry.mime === mime);
    if (hit) return { type: hit.raw, convert: false };
  }
  for (const mime of CONVERT_TYPES) {
    const hit = normalized.find((entry) => entry.mime === mime);
    if (hit) return { type: hit.raw, convert: true };
  }
  return null;
}

export interface ClipboardImage {
  mimeType: string;
  fileName: string;
  bytes: Buffer;
}

/**
 * 从系统粘贴板取一张图。
 *
 * 存在的意义：企业微信 / 微信 / 浏览器交给我们渲染进程的只是一条临时文件路径，
 * 复制动作结束后那个文件就没了（读的时候炸成 `NotReadableError`），但位图本身
 * 还留在粘贴板上 —— 这条路不经过文件系统，是粘贴附件最后一条能救回来的路。
 *
 * Electron 44 起同步的 `clipboard.readImage()` 已经移除，只能 `read()` + `getType()`。
 */
export async function readClipboardImage(): Promise<ClipboardImage | null> {
  let items: Electron.ClipboardItem[];
  try {
    items = await clipboard.read();
  } catch {
    return null;
  }
  for (const item of items) {
    const picked = pickImageType(item.types ?? []);
    if (picked === null) continue;
    try {
      const blob = await item.getType(picked.type);
      if (!(blob instanceof Blob)) continue;
      const raw = Buffer.from(await blob.arrayBuffer());
      if (raw.length === 0) continue;
      if (!picked.convert) {
        const mimeType = normalizeType(picked.type);
        return { mimeType, fileName: `clipboard${EXT_BY_TYPE[mimeType] ?? ".bin"}`, bytes: raw };
      }
      // TIFF / BMP：`nativeImage` 能解码的直接转 PNG，转不出来的跳过（宁可不取也不落坏档）。
      const png = nativeImage.createFromBuffer(raw).toPNG();
      if (png.length > 0) return { mimeType: "image/png", fileName: "clipboard.png", bytes: png };
    } catch {
      /* 这一种表示读不出来就换下一种 / 下一条 */
    }
  }
  return null;
}
