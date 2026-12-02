// Media URL classification and resolution for rich-content previews.

const VIDEO_EXT = /\.(mp4|webm|ogg|mov|m4v)(\?.*)?$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)(\?.*)?$/i;

export function isDataUrl(src: string): boolean {
  return src.startsWith("data:");
}

export function isHttpUrl(src: string): boolean {
  return /^https?:\/\//i.test(src);
}

export function isVideoSrc(src: string): boolean {
  return VIDEO_EXT.test(src.trim());
}

export function isImageSrc(src: string): boolean {
  const s = src.trim();
  if (isDataUrl(s)) return s.startsWith("data:image/");
  return IMAGE_EXT.test(s);
}

export function isLocalPath(src: string): boolean {
  const s = src.trim();
  if (isDataUrl(s) || isHttpUrl(s)) return false;
  return true;
}

/** Normalize fenced webpage / video body to a single URL line. */
export function firstUrlLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#")) ?? "";
}

/** Resolve src for display: data/http pass through; local paths via loadMedia. */
export async function resolveMediaSrc(src: string, loadMedia?: (path: string) => Promise<string | null>): Promise<string | null> {
  const trimmed = src.trim();
  if (trimmed === "") return null;
  if (isDataUrl(trimmed) || isHttpUrl(trimmed)) return trimmed;
  if (!loadMedia) return null;
  return loadMedia(trimmed);
}

export function safeExternalUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === "https:" || url.protocol === "http:") return url.toString();
  } catch {
    /* ignore */
  }
  return null;
}
