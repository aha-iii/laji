/**
 * Extensions a desktop browser displays itself (page, image, media, PDF).
 * Source files such as `.js` / `.ts` / `.css` are omitted: the OS may open them
 * in an editor, and the "open in external browser" action stays hidden.
 */
const BROWSER_OPENABLE_EXT = new Set([
  "html",
  "htm",
  "xhtml",
  "shtml",
  "svg",
  "xml",
  "pdf",
  "png",
  "apng",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "mp4",
  "webm",
  "ogv",
  "ogg",
  "mp3",
  "wav",
]);

/** True when the path's final extension is something a browser can open, e.g. `.html`. */
export function isBrowserOpenablePath(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  return BROWSER_OPENABLE_EXT.has(base.slice(dot + 1).toLowerCase());
}
