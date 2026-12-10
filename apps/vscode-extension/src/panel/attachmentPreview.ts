import * as fs from "node:fs/promises";
import * as path from "node:path";

import { isImagePath } from "@laji/client-core/shared/prompt";

/** Max bytes for in-webview image preview (matches Desktop `files:readBlob`). */
export const PREVIEW_MAX_BYTES = 12 * 1024 * 1024;

/** Data URL for chat inline preview; null when missing, too large, or not an image. */
export async function readWorkspaceAttachmentPreview(root: string, rel: string): Promise<string | null> {
  if (!isImagePath(rel)) return null;
  const abs = path.resolve(root, rel);
  const inside = path.relative(root, abs);
  if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return null;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(abs);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > PREVIEW_MAX_BYTES) return null;
  const buf = await fs.readFile(abs);
  const mimeType = mimeFromPath(rel);
  return `data:${mimeType};base64,${buf.toString("base64")}`;
}

function mimeFromPath(rel: string): string {
  const ext = path.extname(rel).slice(1).toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}
