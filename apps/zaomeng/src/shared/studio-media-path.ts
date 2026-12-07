// 工作区素材相对路径 ↔ `laji-media://` URL。
//
// 主进程（main/studio-media-protocol.ts）拿它把 URL 还原成文件路径，渲染层用同一个函数
// 生成 img/video/audio 的 src，两边不能各写一份。

export const STUDIO_MEDIA_SCHEME = "laji-media";
/** URL 的 host：写作 laji-media://media/素材/a.png。 */
export const STUDIO_MEDIA_HOST = "media";

/** 扩展名 → 媒体类型。渲染层要用它决定图标和预览方式，主进程的 mediaKindOf 只管落盘。 */
export function mediaKindOfRel(rel: string): "image" | "video" | "audio" | "text" {
  const ext = (rel.split(".").pop() ?? "").toLowerCase();
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "avif") return "image";
  if (ext === "mp4" || ext === "mov" || ext === "webm") return "video";
  if (ext === "mp3" || ext === "wav" || ext === "m4a") return "audio";
  return "text";
}

/** 工作区相对路径 → laji-media:// URL。 */
export function studioMediaUrl(rel: string): string {
  const encoded = rel
    .split("/")
    .filter((seg) => seg !== "")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return STUDIO_MEDIA_SCHEME + "://" + STUDIO_MEDIA_HOST + "/" + encoded;
}

/** URL 的 pathname → 工作区相对路径；空、越界、编码坏掉都回 null。 */
export function relFromMediaUrl(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = pathname
      .replace(/^\/+/, "")
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return null;
  }
  if (decoded === "") return null;
  const segs = decoded.split("/");
  if (segs.some((seg) => seg === ".." || seg === "." || seg === "")) return null;
  return decoded;
}
