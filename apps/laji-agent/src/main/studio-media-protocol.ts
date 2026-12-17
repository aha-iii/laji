// laji-media://——把工作区素材直接喂给渲染进程，用来预览参考图/参考视频/配乐。
//
// 为什么不走 data URL：一张 4K 参考图或一段 30MB 的参考视频塞进 IPC 会把主进程和渲染进程
// 都拖住，而且 mediaDataUrl 有体积上限。协议层用 net.fetch(file://) 转发，Electron 自己
// 处理 Range 请求，所以视频能拖进度条。
//
// 路径规则（工作区相对路径 ↔ URL）在 shared/studio-media-path.ts，纯函数、可单测。

import { net, protocol } from "electron";
import type { CustomScheme } from "electron";
import { readFile, realpath, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { isHtmlFilePath, PROTOTYPE_PREVIEW_HOST, prototypeWorkspaceScope } from "../shared/prototype-preview-path";
import { STUDIO_MEDIA_HOST, STUDIO_MEDIA_SCHEME, relFromMediaUrl } from "../shared/studio-media-path";
import { PREVIEW_MAX_BYTES, resolveInside } from "./files";
import { HTML_FILE_PREVIEW_SHELL, PROTOTYPE_PREVIEW_LAYOUT } from "./prototype-preview-document";
import { resolveVideoWallpaper, WALLPAPER_MEDIA_HOST } from "./skin-wallpapers";

export const PROTOTYPE_PREVIEW_CSP = [
  "default-src 'none'",
  "sandbox allow-scripts",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  // 预览页常用相对路径引工作区里的截图/字体；iframe 内相对 URL 仍落在 laji-media:// 上，
  // 协议层只读该工作区内的文件。data: 保留给内联小图。
  "img-src data: laji-media:",
  "font-src data: laji-media:",
  "media-src data: laji-media:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

async function serveHtmlPreview(
  request: Request,
  workspaceOf: () => string | null,
  workspace: string,
  rel: string,
  params: URLSearchParams,
): Promise<Response> {
  if (request.method !== "HEAD" && request.method !== "GET") return new Response(null, { status: 405 });
  if (!isHtmlFilePath(rel) || params.get("workspace") !== await prototypeWorkspaceScope(workspace)) {
    return new Response(null, { status: 403 });
  }
  const abs = resolveInside(workspace, rel);
  if (!abs) return new Response(null, { status: 403 });

  try {
    const [root, file] = await Promise.all([realpath(workspace), realpath(abs)]);
    if (!resolveInside(root, file)) return new Response(null, { status: 403 });
    const info = await stat(file);
    if (!info.isFile()) return new Response(null, { status: 404 });
    if (info.size > PREVIEW_MAX_BYTES) return new Response(null, { status: 413 });
    if (workspaceOf() !== workspace) return new Response(null, { status: 409 });

    const headers = {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PROTOTYPE_PREVIEW_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (request.method === "HEAD") {
      return new Response(null, { headers: { ...headers, "access-control-allow-origin": "*" } });
    }
    const view = params.get("view");
    if (view === "draft") return new Response(HTML_FILE_PREVIEW_SHELL, { headers });
    const html = await readFile(file, "utf8");
    return new Response(view === "file" ? html : html + PROTOTYPE_PREVIEW_LAYOUT, { headers });
  } catch {
    return new Response(null, { status: 404 });
  }
}

/**
 * Declared by `index.ts` together with the plugin scheme: a second
 * registerSchemesAsPrivileged() call replaces the list rather than extending it.
 */
export const STUDIO_MEDIA_SCHEME_REGISTRATION: CustomScheme = {
  scheme: STUDIO_MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};

/**
 * 把 laji-media://media/<工作区相对路径> 映射到工作区里的真实文件。
 *
 * 只放行工作区内的文件：解析出的绝对路径必须以工作区根为前缀，否则 403。
 */
export function handleStudioMediaProtocol(workspaceOf: () => string | null, userDataDir: string): void {
  protocol.handle(STUDIO_MEDIA_SCHEME, async (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("bad url", { status: 400 });
    }
    if (url.host === WALLPAPER_MEDIA_HOST) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
      const rel = relFromMediaUrl(url.pathname);
      const file = rel === null ? null : resolveVideoWallpaper(userDataDir, rel);
      if (!file) return new Response(null, { status: 404 });
      return net.fetch(pathToFileURL(file).toString(), { method: request.method, headers: request.headers });
    }
    if (url.hostname !== STUDIO_MEDIA_HOST && url.host !== PROTOTYPE_PREVIEW_HOST) {
      return new Response("forbidden", { status: 403 });
    }
    const workspace = workspaceOf();
    if (workspace === null || workspace === "") return new Response("no workspace", { status: 409 });
    const rel = relFromMediaUrl(url.pathname);
    if (rel === null) return new Response("forbidden", { status: 403 });
    if (url.host === PROTOTYPE_PREVIEW_HOST && isHtmlFilePath(rel)) {
      return serveHtmlPreview(request, workspaceOf, workspace, rel, url.searchParams);
    }
    const root = path.resolve(workspace);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return new Response("forbidden", { status: 403 });

    // net.fetch 走 Electron 自己的文件加载器：Range、缓存、断点都交给它。
    return net.fetch(pathToFileURL(abs).toString());
  });
}
