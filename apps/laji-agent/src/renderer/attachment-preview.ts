import { workspaceKey } from "../shared/run-list";
import { invoke } from "./bridge";

const previewCache = new Map<string, string>();

/**
 * Cache key for a thumbnail. Attachment paths are workspace-**relative** (`.laji/paste/…`),
 * so the same path under two workspaces is two different files; keying on the path alone
 * served the previous workspace's pixels — or, after a switch, nothing at all.
 */
export function attachmentPreviewKey(workspaceRoot: string, path: string): string {
  return `${workspaceKey(workspaceRoot)}\0${path}`;
}

/**
 * Data URL for composer image thumbnails; results are memoized per workspace for the session.
 * `workspaceRoot` must be the root the main process will resolve `path` against (the currently
 * open workspace), otherwise the read misses and the card reports "no preview".
 */
export async function loadAttachmentPreview(workspaceRoot: string, path: string): Promise<string | null> {
  const key = attachmentPreviewKey(workspaceRoot, path);
  const hit = previewCache.get(key);
  if (hit) return hit;
  const blob = await invoke("files:readBlob", { path });
  if (!blob) return null;
  const url = `data:${blob.mimeType};base64,${blob.dataBase64}`;
  previewCache.set(key, url);
  return url;
}
