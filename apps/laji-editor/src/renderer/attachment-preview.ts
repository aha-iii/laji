import { invoke } from "./bridge";

const previewCache = new Map<string, string>();

/** Data URL for composer image thumbnails; results are memoized for the session. */
export async function loadAttachmentPreview(path: string): Promise<string | null> {
  const hit = previewCache.get(path);
  if (hit) return hit;
  const blob = await invoke("files:readBlob", { path });
  if (!blob) return null;
  const url = `data:${blob.mimeType};base64,${blob.dataBase64}`;
  previewCache.set(path, url);
  return url;
}
