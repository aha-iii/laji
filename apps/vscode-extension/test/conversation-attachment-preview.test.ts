import { describe, expect, it } from "vitest";

import { resolveAttachmentPreviewLoader } from "../../../packages/laji-ui/src/components/Conversation";

const dedicated = async (path: string) => `dedicated:${path}`;
const media = async (path: string) => `media:${path}`;

describe("resolveAttachmentPreviewLoader", () => {
  it("keeps the dedicated loader when the host passes both", async () => {
    const load = resolveAttachmentPreviewLoader(dedicated, media);
    await expect(load?.(".laji/paste/a.png")).resolves.toBe("dedicated:.laji/paste/a.png");
  });

  it("falls back to loadMedia when the host only passes loadMedia", async () => {
    // VS Code 面板 / 桌面端 / laji-editor 都只传 loadMedia：暂停折叠框此前因此显示「无法预览图片」占位。
    const load = resolveAttachmentPreviewLoader(undefined, media);
    await expect(load?.(".laji/paste/a.png")).resolves.toBe("media:.laji/paste/a.png");
  });

  it("stays undefined when the host passes neither", () => {
    expect(resolveAttachmentPreviewLoader(undefined, undefined)).toBeUndefined();
  });
});
