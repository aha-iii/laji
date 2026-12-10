import { defaultPasteName } from "@laji/ui/paste-attach";

import { onHostMessage, post } from "./vscode";

const SAVE_PASTE_TIMEOUT_MS = 15_000;
let seq = 0;
let subscribed = false;
const pending = new Map<number, { resolve: (paths: string[]) => void; reject: (e: Error) => void }>();

function ensureSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  onHostMessage((msg) => {
    if (msg.type !== "savePasteResult") return;
    const slot = pending.get(msg.requestId);
    if (!slot) return;
    pending.delete(msg.requestId);
    if (msg.error) {
      slot.reject(new Error(msg.error));
      return;
    }
    slot.resolve(msg.paths);
  });
}

function toBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

/** Save clipboard / dropped files via the extension host; returns workspace-relative paths. */
export async function savePasteAttachments(files: File[]): Promise<string[]> {
  ensureSubscription();
  const items = await Promise.all(
    files.map(async (file, index) => {
      const buf = new Uint8Array(await file.arrayBuffer());
      return {
        name: file.name || defaultPasteName(file.type, index),
        mimeType: file.type || "application/octet-stream",
        dataBase64: toBase64(buf),
      };
    }),
  );
  const requestId = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    post({ type: "savePaste", requestId, items });
    window.setTimeout(() => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      reject(new Error("save paste timed out"));
    }, SAVE_PASTE_TIMEOUT_MS);
  });
}
