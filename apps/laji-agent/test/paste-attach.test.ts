import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();

vi.mock("../src/renderer/bridge", () => ({
  invoke: (method: string, params: unknown) => invoke(method, params),
}));

const { savePasteAttachments } = await import("../src/renderer/paste-attach");

/** Chromium 读 blob 失败时抛的就是这个形状。 */
function notReadable(): Error {
  const error = new Error(
    "The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.",
  );
  error.name = "NotReadableError";
  return error;
}

function fakeFile(overrides: { name?: string; size?: number; bytes?: () => Promise<ArrayBuffer>; path?: string }): File {
  const file = {
    name: overrides.name ?? "企业微信截图_1796793514061.png",
    type: "image/png",
    size: overrides.size ?? 8,
    arrayBuffer: overrides.bytes ?? (async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer),
  };
  return file as unknown as File;
}

beforeEach(() => {
  invoke.mockReset();
  vi.stubGlobal("window", { nerve: { getPathForFile: () => "/var/folders/wecom/企业微信截图_1796793514061.png" } });
});

describe("savePasteAttachments", () => {
  it("falls back to the pasted bytes when the clipboard path is already gone", async () => {
    invoke.mockImplementation(async (method: string) => {
      if (method === "files:savePaste") {
        const first = invoke.mock.calls.filter(([m]) => m === "files:savePaste").length === 1;
        if (first) throw new Error("cannot attach 企业微信截图_1.png: not a readable file");
        return { items: [{ path: ".laji/paste/企业微信截图_1.png" }], directories: [] };
      }
      throw new Error(`unexpected ${method}`);
    });

    const saved = await savePasteAttachments([fakeFile({})]);
    expect(saved.paths).toEqual([".laji/paste/企业微信截图_1.png"]);
    const retry = invoke.mock.calls.filter(([m]) => m === "files:savePaste")[1]?.[1] as {
      items: { dataBase64: string; sourcePath: string }[];
    };
    expect(retry.items[0]?.sourcePath).toBe("");
    expect(retry.items[0]?.dataBase64).not.toBe("");
  });

  it("rescues a paste from the system clipboard bitmap when the bytes are gone too", async () => {
    const file = fakeFile({
      bytes: async () => {
        throw notReadable();
      },
    });
    invoke.mockImplementation(async (method: string) => {
      if (method === "files:savePaste") throw new Error("cannot attach x: not a readable file");
      if (method === "files:saveClipboardImage") {
        return { path: ".laji/paste/clipboard.png", name: "clipboard.png", mimeType: "image/png", binary: true };
      }
      throw new Error(`unexpected ${method}`);
    });

    const saved = await savePasteAttachments([file], [], "paste");
    expect(saved.paths).toEqual([".laji/paste/clipboard.png"]);
  });

  it("copies a dropped file:// path straight through the main process", async () => {
    invoke.mockImplementation(async (method: string, params: unknown) => {
      if (method !== "files:savePaste") throw new Error(`unexpected ${method}`);
      const item = (params as { items: { name: string; sourcePath: string; dataBase64: string }[] }).items[0]!;
      // 聊天窗口拖图只给路径，不能把整个文件读进 IPC。
      expect(item.sourcePath).toBe("/var/folders/wecom/企业微信截图_1796793514061.png");
      expect(item.dataBase64).toBe("");
      return { items: [{ path: ".laji/paste/企业微信截图_1796793514061.png" }], directories: [] };
    });

    const saved = await savePasteAttachments([], ["/var/folders/wecom/企业微信截图_1796793514061.png"]);
    expect(saved.paths).toEqual([".laji/paste/企业微信截图_1796793514061.png"]);
  });

  it("does not fake a dropped image from the clipboard", async () => {
    invoke.mockImplementation(async (method: string) => {
      if (method === "files:savePaste") throw new Error("cannot attach tmp.png: not a readable file");
      if (method === "files:saveClipboardImage") return { path: ".laji/paste/clipboard-3.png" };
      throw new Error(`unexpected ${method}`);
    });

    const saved = await savePasteAttachments([], ["/var/folders/wecom/tmp.png"]);
    // 拖拽不写剪贴板，贴板上那张图可能是上一次复制的：宁可报读不到，不挂一张错的。
    expect(saved.paths).toEqual([""]);
    expect(saved.failures).toHaveLength(1);
    expect(invoke.mock.calls.map(([m]) => m)).not.toContain("files:saveClipboardImage");
  });

  it("says what to do instead of echoing the raw DOMException", async () => {
    const file = fakeFile({
      bytes: async () => {
        throw notReadable();
      },
    });
    invoke.mockImplementation(async (method: string) => {
      if (method === "files:savePaste") throw new Error("cannot attach x: not a readable file");
      if (method === "files:saveClipboardImage") return null;
      throw new Error(`unexpected ${method}`);
    });

    await expect(savePasteAttachments([file])).resolves.toMatchObject({ paths: [""] });
    const failed = await savePasteAttachments([file]);
    expect(failed.failures.join(" ")).toMatch(/另存到磁盘/);
  });

  it("keeps the readable images of a batch when one temp path is gone", async () => {
    invoke.mockImplementation(async (method: string, params: unknown) => {
      if (method !== "files:savePaste") throw new Error("clipboard has no readable image data");
      const item = (params as { items: { name: string; sourcePath: string }[] }).items[0]!;
      if (item.sourcePath.endsWith("gone.png")) throw new Error("cannot attach gone.png: not a readable file");
      return { items: [{ path: `.laji/paste/${item.name}` }], directories: [] };
    });

    const saved = await savePasteAttachments([], ["/tmp/a.png", "/tmp/gone.png", "/tmp/c.png"]);
    // 失败的那一格留空串：既不错位，也不会变成一个空附件。
    expect(saved.paths).toEqual([".laji/paste/a.png", "", ".laji/paste/c.png"]);
    expect(saved.failures).toHaveLength(1);
  });

  it("spends the clipboard bitmap at most once per batch", async () => {
    let clipboardCalls = 0;
    invoke.mockImplementation(async (method: string) => {
      if (method === "files:savePaste") throw new Error("cannot attach x: not a readable file");
      if (method === "files:saveClipboardImage") {
        clipboardCalls += 1;
        return { path: ".laji/paste/clipboard.png", name: "clipboard.png", mimeType: "image/png", binary: true };
      }
      throw new Error(`unexpected ${method}`);
    });

    const saved = await savePasteAttachments([], ["/tmp/a.png", "/tmp/b.png"], "paste");
    expect(clipboardCalls).toBe(1);
    expect(saved.paths).toEqual([".laji/paste/clipboard.png", ""]);
    expect(saved.failures).toHaveLength(1);
  });
});
