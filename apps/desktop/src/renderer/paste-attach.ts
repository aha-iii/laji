import { defaultPasteName } from "@nerve-ext/webview/paste-attach";

import { invoke } from "./bridge";

function toBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

/** Save clipboard / dropped files via the main process; returns workspace-relative paths. */
export async function savePasteAttachments(files: File[]): Promise<string[]> {
  const items = await Promise.all(
    files.map(async (file, index) => {
      const sourcePath = (file as File & { path?: string }).path ?? "";
      if (sourcePath) {
        return {
          name: file.name || defaultPasteName(file.type, index),
          mimeType: file.type || "application/octet-stream",
          dataBase64: "",
          sourcePath,
        };
      }
      const buf = new Uint8Array(await file.arrayBuffer());
      return {
        name: file.name || defaultPasteName(file.type, index),
        mimeType: file.type || "application/octet-stream",
        dataBase64: toBase64(buf),
        sourcePath: "",
      };
    }),
  );
  const saved = await invoke("files:savePaste", { items });
  return saved.map((s) => s.path);
}
