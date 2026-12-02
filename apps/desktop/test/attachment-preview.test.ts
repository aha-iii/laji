// 附件缩略图的解析基准：路径是工作区相对的，必须绑定「当前打开的工作区」，
// 否则切了工作区之后同一路径会命中上一个工作区的缓存或读不到文件（「无法预览图片」）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { attachmentPreviewKey, loadAttachmentPreview } from "../src/renderer/attachment-preview";

/** Fake preload bridge: counts reads and makes every read return a distinct data URL. */
function installFakeBridge(): string[] {
  const reads: string[] = [];
  vi.stubGlobal("window", {
    nerve: {
      invoke: (method: string, params: { path: string }) => {
        reads.push(`${method}:${params.path}`);
        return Promise.resolve({
          path: params.path,
          mimeType: "image/png",
          dataBase64: Buffer.from(`read-${reads.length}`).toString("base64"),
          sizeBytes: 4,
        });
      },
    },
  });
  return reads;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("attachmentPreviewKey", () => {
  it("以规范化后的工作区根区分同一相对路径", () => {
    const rel = ".laji/paste/paste-1.png";
    expect(attachmentPreviewKey("D:\\ws\\a\\", rel)).toBe(attachmentPreviewKey("d:/ws/a", rel));
    expect(attachmentPreviewKey("D:/ws/a", rel)).not.toBe(attachmentPreviewKey("D:/ws/b", rel));
  });
});

describe("loadAttachmentPreview", () => {
  it("同工作区命中缓存，换工作区必须重新读文件", async () => {
    const reads = installFakeBridge();
    const rel = ".laji/paste/paste-2.png";

    const firstA = await loadAttachmentPreview("D:\\ws\\a", rel);
    const secondA = await loadAttachmentPreview("D:\\ws\\a", rel);
    expect(secondA).toBe(firstA);
    expect(reads).toHaveLength(1);

    const inB = await loadAttachmentPreview("D:\\ws\\b", rel);
    expect(reads).toHaveLength(2);
    expect(inB).not.toBe(firstA);
  });

  it("主进程读不到文件时返回 null（卡片显示「无法预览图片」）", async () => {
    vi.stubGlobal("window", { nerve: { invoke: () => Promise.resolve(null) } });
    await expect(loadAttachmentPreview("D:/ws/a", ".laji/paste/missing.png")).resolves.toBeNull();
  });
});
