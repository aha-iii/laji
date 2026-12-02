import type { WorkbenchHost } from "./host";

const previewCache = new Map<string, string>();

/** Data URL for image previews; results are memoized for the session. */
export async function loadAttachmentPreview(host: WorkbenchHost, path: string): Promise<string | null> {
  const hit = previewCache.get(path);
  if (hit) return hit;
  const blob = (await host.invoke("files:readBlob", { path })) as {
    mimeType: string;
    dataBase64: string;
  } | null;
  if (!blob) return null;
  const url = `data:${blob.mimeType};base64,${blob.dataBase64}`;
  previewCache.set(path, url);
  return url;
}
