import { STUDIO_MEDIA_SCHEME, studioMediaUrl } from "./studio-media-path";

export const PROTOTYPE_PREVIEW_HOST = "prototype";
export const HTML_FILE_PREVIEW_CONTENT = "laji:html-file-content";

export function isHtmlFilePath(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function isPrototypePreviewUrl(raw?: string): boolean {
  return raw?.startsWith(`${STUDIO_MEDIA_SCHEME}://${PROTOTYPE_PREVIEW_HOST}/`) ?? false;
}

/** Bind a preview URL to the workspace it was issued for. */
export async function prototypeWorkspaceScope(workspace: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(workspace));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function prototypePreviewUrl(workspace: string, path: string, view?: "file" | "draft"): Promise<string> {
  const url = new URL(studioMediaUrl(path));
  url.hostname = PROTOTYPE_PREVIEW_HOST;
  url.searchParams.set("workspace", await prototypeWorkspaceScope(workspace));
  if (view) url.searchParams.set("view", view);
  return url.toString();
}
