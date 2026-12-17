import path from "node:path";
import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { describe, expect, it, vi } from "vitest";

/**
 * `laji-media://` 的注册参数与请求边界。
 *
 * 渲染层能不能 fetch 到它取决于两处：这个 scheme 要带 `supportFetchAPI`，
 * 且窗口 CSP 的 `connect-src` 要列上它（见 src/main/csp.ts）——两者缺一都会在
 * 产物面板「复制图片」里变成 `Failed to fetch`，而 <img> 缩略图照样正常。
 */
const handled: { scheme: string; handler: (req: Request) => Promise<Response> }[] = [];
const registered: { privileges: Record<string, unknown> }[] = [];

vi.mock("electron", () => ({
  net: {
    fetch: () =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png", "cache-control": "no-cache" },
        }),
      ),
  },
  protocol: {
    registerSchemesAsPrivileged: (list: { privileges: Record<string, unknown> }[]) => registered.push(...list),
    handle: (scheme: string, handler: (req: Request) => Promise<Response>) => handled.push({ scheme, handler }),
  },
}));

const { handleStudioMediaProtocol, STUDIO_MEDIA_SCHEME_REGISTRATION } = await import("../src/main/studio-media-protocol");
const { studioMediaUrl } = await import("../src/shared/studio-media-path");
const { prototypePreviewUrl } = await import("../src/shared/prototype-preview-path");
const { importUserWallpapers, readUserWallpaper, skinWallpapersDir } = await import("../src/main/skin-wallpapers");

const WORKSPACE = path.resolve("/tmp/laji-proto-ws");

function handlerFor(workspace: string | null, userDataDir = WORKSPACE): (reqUrl: string, method?: string) => Promise<Response> {
  handled.length = 0;
  handleStudioMediaProtocol(() => workspace, userDataDir);
  const first = handled[0];
  if (first === undefined) throw new Error("protocol.handle was not called");
  expect(first.scheme).toBe("laji-media");
  return (reqUrl: string, method = "GET") => first.handler(new Request(reqUrl, { method }));
}

describe("laji-media protocol", () => {
  it("declares a fetch-capable, CORS-enabled scheme", () => {
    // Registration happens in index.ts: a second registerSchemesAsPrivileged()
    // call would replace this list, so the privileges are asserted here as data.
    expect(STUDIO_MEDIA_SCHEME_REGISTRATION.privileges).toMatchObject({
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
    });
  });

  it("serves a workspace image to the renderer", async () => {
    const res = await handlerFor(WORKSPACE)(studioMediaUrl("out/a.png"));
    expect(res.status).toBe(200);
    // 上游类型要保住：复制到剪贴板时靠它判断是否还要转 png。
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("reports a missing workspace instead of guessing", async () => {
    const res = await handlerFor(null)(studioMediaUrl("a.png"));
    expect(res.status).toBe(409);
  });

  it("rejects a foreign host", async () => {
    const res = await handlerFor(WORKSPACE)("laji-media://elsewhere/a.png");
    expect(res.status).toBe(403);
  });

  it("serves imported video wallpapers without a workspace and rejects other paths or methods", async () => {
    const userData = await mkdtemp(path.join(tmpdir(), "laji-wallpaper-"));
    try {
      const source = path.join(userData, "晚霞.webm");
      await writeFile(source, "video");
      expect(importUserWallpapers(userData, [source])).toEqual(["晚霞.webm"]);
      const wallpaper = readUserWallpaper(userData, "晚霞.webm");
      expect(wallpaper).toBe(`laji-media://wallpapers/${encodeURIComponent("晚霞.webm")}`);
      const request = handlerFor(null, userData);
      expect((await request(wallpaper!)).status).toBe(200);
      expect((await request(wallpaper!, "POST")).status).toBe(405);
      await mkdir(path.join(skinWallpapersDir(userData), "nested"));
      await writeFile(path.join(skinWallpapersDir(userData), "nested", "a.mp4"), "video");
      expect((await request("laji-media://wallpapers/nested/a.mp4")).status).toBe(404);
      expect((await request("laji-media://wallpapers/missing.mp4")).status).toBe(404);
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });

  it("serves scoped HTML with the prototype policy and rejects other files or workspaces", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "laji-prototype-"));
    const file = "输入栏.html";
    try {
      await writeFile(path.join(workspace, file), "<button>切换</button>");
      const request = handlerFor(workspace);
      const url = await prototypePreviewUrl(workspace, file);
      expect((await request(url, "HEAD")).status).toBe(200);
      const res = await request(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const csp = res.headers.get("content-security-policy");
      expect(csp).toContain("sandbox allow-scripts");
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).toContain("img-src data: laji-media:");
      const html = await res.text();
      expect(html).toContain("<button>切换</button>");
      expect(html).toContain("laji:prototype-height");
      // 量高时要先压掉 min-height：否则 100vh 跟着 iframe 长高，报高会一路自增。
      expect(html).toContain("'min-height', '0', 'important'");
      // 还有一道兜底：贴着视口却要继续变高的上报（内层 height:100vh 的回授）直接丢掉。
      expect(html).toContain("Math.abs(height - window.innerHeight) <= 4");
      const filePreview = await request(await prototypePreviewUrl(workspace, file, "file"));
      expect(await filePreview.text()).toBe("<button>切换</button>");
      expect(filePreview.headers.get("content-security-policy")).toBe(csp);
      const draftPreview = await request(await prototypePreviewUrl(workspace, file, "draft"));
      expect(await draftPreview.text()).toContain("laji:html-file-content");
      expect(draftPreview.headers.get("content-security-policy")).toBe(csp);
      expect((await request(await prototypePreviewUrl(workspace, "missing.html"))).status).toBe(404);
      // 预览页里的相对截图/字体落在同一个 host 上，按工作区素材读取（以前一律 403，页面破图）。
      const asset = await request("laji-media://prototype/glass-shots/abyss.png");
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toBe("image/png");
      expect((await request(await prototypePreviewUrl(WORKSPACE, file))).status).toBe(403);
    } finally {
      await rm(path.join(workspace, file), { force: true });
      await rmdir(workspace);
    }
  });
});
