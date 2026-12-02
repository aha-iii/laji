import { onHostMessage, post } from "./host-bridge";

const PREVIEW_TIMEOUT_MS = 8_000;
const previewCache = new Map<string, string>();
const pending = new Map<number, { path: string; resolve: (url: string | null) => void }>();
let seq = 0;
let subscribed = false;

function ensureSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  onHostMessage((msg) => {
    if (msg.type !== "attachmentPreviewResult") return;
    const slot = pending.get(msg.requestId);
    if (!slot) return;
    pending.delete(msg.requestId);
    if (msg.error || !msg.dataUrl) {
      slot.resolve(null);
      return;
    }
    previewCache.set(slot.path, msg.dataUrl);
    slot.resolve(msg.dataUrl);
  });
}

/** Data URL for composer / conversation inline image previews. */
export async function loadAttachmentPreview(path: string): Promise<string | null> {
  ensureSubscription();
  const hit = previewCache.get(path);
  if (hit) return hit;
  const requestId = ++seq;
  return new Promise((resolve) => {
    pending.set(requestId, { path, resolve });
    post({ type: "readAttachmentPreview", requestId, path });
    window.setTimeout(() => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      resolve(null);
    }, PREVIEW_TIMEOUT_MS);
  });
}
