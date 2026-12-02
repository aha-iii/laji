/** Copy / download helpers for inline chat image previews. */

export async function blobFromUrl(url: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`fetch image failed: ${res.status}`);
  }
  return res.blob();
}

/** Chromium 只允许往剪贴板写 image/png，其它格式先在 canvas 上转一道。 */
async function toPngBlob(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("encode image/png failed");
  return png;
}

/** 图片 → 系统剪贴板。data URL 和 `laji-media://` 都走这条，fetch 认任何同源可读地址。 */
export async function copyImageFromUrl(url: string): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("clipboard unsupported");
  }
  const blob = await blobFromUrl(url);
  const png = blob.type === "image/png" ? blob : await toPngBlob(blob);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

export function downloadImageFromUrl(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "image.png";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
