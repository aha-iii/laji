import { describe, expect, it, vi } from "vitest";
import { dataTransferFilePaths, dataTransferFilesSettled, dataTransferHasFiles } from "@laji/ui/paste-attach";

function fakeData(payload: Record<string, string>): DataTransfer {
  return {
    types: Object.keys(payload),
    files: [],
    getData: (type: string) => payload[type] ?? "",
  } as unknown as DataTransfer;
}

describe("dataTransferFilePaths", () => {
  it("accepts a chat-app drag that only carries text/uri-list", () => {
    const data = fakeData({
      "text/uri-list": "file:///var/folders/wecom/%E4%BC%81%E4%B8%9A.png",
    });
    expect(dataTransferHasFiles(data)).toBe(true);
    expect(dataTransferFilePaths(data)).toEqual(["/var/folders/wecom/企业.png"]);
  });

  it("reads image paths out of dragged html", () => {
    const data = fakeData({
      "text/html": '<meta charset="utf-8"><img src="file:///tmp/shot.png" width="320">',
    });
    expect(dataTransferFilePaths(data)).toEqual(["/tmp/shot.png"]);
  });

  it("ignores remote urls and duplicates", () => {
    const data = fakeData({
      "text/uri-list": "# comment\r\nhttps://example.com/a.png\r\nfile:///tmp/a.png\r\nfile:///tmp/a.png",
      "text/html": '<img src="file:///tmp/a.png">',
    });
    expect(dataTransferFilePaths(data)).toEqual(["/tmp/a.png"]);
  });

  it("does not claim a plain text drag", () => {
    expect(dataTransferHasFiles(fakeData({ "text/plain": "hello" }))).toBe(false);
  });
});

function file(name: string, size: number): File {
  return { name, size } as unknown as File;
}

function fakeDrop(immediate: File[], handles: (File | null)[]): { data: DataTransfer; handleCalls: () => number } {
  let calls = 0;
  const items = handles.map((handle) => ({
    kind: "file",
    getAsFile: () => null,
    getAsFileSystemHandle: async () => {
      calls += 1;
      return handle ? { getFile: async () => handle } : null;
    },
  }));
  const files = Object.assign([...immediate], { item: (i: number) => immediate[i] ?? null });
  return { data: { types: ["Files"], files, items } as unknown as DataTransfer, handleCalls: () => calls };
}

describe("dataTransferFilesSettled", () => {
  it("waits for the file handles a chat app gives only for the later images", async () => {
    const first = file("企业微信截图_1.png", 2048);
    const second = file("企业微信截图_2.png", 4096);
    const { data } = fakeDrop([first], [first, second]);

    const files = await dataTransferFilesSettled(data);
    expect(files.map((f) => f.name)).toEqual(["企业微信截图_1.png", "企业微信截图_2.png"]);
  });

  it("replaces a zero-byte placeholder instead of attaching it twice", async () => {
    const placeholder = file("企业微信截图_2.png", 0);
    const real = file("企业微信截图_2.png", 4096);
    const { data } = fakeDrop([placeholder], [real]);

    const files = await dataTransferFilesSettled(data);
    expect(files).toHaveLength(1);
    expect(files[0]!.size).toBe(4096);
  });

  it("skips the handle round trip when every item already came through", async () => {
    const a = file("a.png", 10);
    const b = file("b.png", 20);
    const { data, handleCalls } = fakeDrop([a, b], [a, b]);

    await dataTransferFilesSettled(data);
    expect(handleCalls()).toBe(0);
  });
});
