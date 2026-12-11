import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FILE_READ_MAX_BYTES, PASTE_MAX_BYTES, WorkspaceFiles, filePathCandidates, resolveInside, resolveReadablePath, toPosixRelative } from "../src/main/files";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-files-"));
  fs.mkdirSync(path.join(root, "src", "nested"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "generated"), { recursive: true });
  fs.writeFileSync(path.join(root, ".gitignore"), "generated/\n*.log\n");
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "src", "nested", "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(path.join(root, "generated", "gen.ts"), "// generated\n");
  fs.writeFileSync(path.join(root, "debug.log"), "noise\n");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("resolveInside", () => {
  it("accepts paths inside the workspace and rejects escapes", () => {
    expect(resolveInside(root, "src/a.ts")).toBe(path.resolve(root, "src/a.ts"));
    expect(resolveInside(root, "./src/../src/a.ts")).toBe(path.resolve(root, "src/a.ts"));
    expect(resolveInside(root, "../outside")).toBeNull();
    expect(resolveInside(root, "src/../../etc/passwd")).toBeNull();
    expect(resolveInside(root, path.resolve(root, "..", "other"))).toBeNull();
  });

  it("renders workspace-relative paths with forward slashes", () => {
    expect(toPosixRelative(root, path.join(root, "src", "nested", "b.ts"))).toBe("src/nested/b.ts");
  });
});

describe("filePathCandidates", () => {
  it("maps shorthand webview paths to the vscode-extension tree", () => {
    expect(filePathCandidates("webview/src/components/ActivityStreamFeed.tsx")).toEqual([
      "webview/src/components/ActivityStreamFeed.tsx",
      "Nerve-agent/apps/vscode-extension/webview/src/components/ActivityStreamFeed.tsx",
    ]);
  });
});

describe("resolveReadablePath", () => {
  it("finds files via monorepo path aliases", async () => {
    const aliasDir = path.join(root, "Nerve-agent", "apps", "vscode-extension", "webview", "src", "components");
    fs.mkdirSync(aliasDir, { recursive: true });
    fs.writeFileSync(path.join(aliasDir, "ActivityStreamFeed.tsx"), "export {};\n");
    const resolved = await resolveReadablePath(root, "webview/src/components/ActivityStreamFeed.tsx");
    expect(resolved?.rel).toBe("Nerve-agent/apps/vscode-extension/webview/src/components/ActivityStreamFeed.tsx");
    const files = new WorkspaceFiles();
    const content = await files.read(root, "webview/src/components/ActivityStreamFeed.tsx");
    expect(content.content).toBe("export {};\n");
  });
});

describe("WorkspaceFiles.listFiles", () => {
  it("honours .gitignore and the default excluded directories", async () => {
    const files = new WorkspaceFiles();
    const { files: list, truncated } = await files.listFiles(root);
    expect(truncated).toBe(false);
    expect(list).toContain("src/a.ts");
    expect(list).toContain("src/nested/b.ts");
    expect(list).toContain(".gitignore");
    expect(list).not.toContain("generated/gen.ts");
    expect(list).not.toContain("debug.log");
    expect(list.some((p) => p.startsWith("node_modules/"))).toBe(false);
  });

  it("ranks search results and returns a prefix for an empty query", async () => {
    const files = new WorkspaceFiles();
    const matches = await files.search(root, "b.ts", 10);
    expect(matches[0]?.path).toBe("src/nested/b.ts");
    const all = await files.search(root, "   ", 3);
    expect(all.length).toBeLessThanOrEqual(3);
  });
});

describe("WorkspaceFiles.tree", () => {
  it("lists one level, directories first, flagging ignored entries", async () => {
    const files = new WorkspaceFiles();
    const top = await files.tree(root, "");
    const byName = new Map(top.map((e) => [e.name, e]));
    expect(byName.get("src")?.kind).toBe("dir");
    expect(byName.get("generated")?.ignored).toBe(true);
    expect(byName.get("node_modules")?.ignored).toBe(true);
    expect(byName.get("debug.log")?.ignored).toBe(true);
    expect(byName.get("src")?.ignored).toBe(false);
    const dirsFirst = top.findIndex((e) => e.kind === "file") > top.findIndex((e) => e.kind === "dir");
    expect(dirsFirst).toBe(true);
  });

  it("refuses to list outside the workspace", async () => {
    const files = new WorkspaceFiles();
    await expect(files.tree(root, "../..")).rejects.toThrow(/escapes the workspace/);
  });
});

describe("WorkspaceFiles.read", () => {
  it("returns file content with size metadata", async () => {
    const files = new WorkspaceFiles();
    const res = await files.read(root, "src/a.ts");
    expect(res.content).toBe("export const a = 1;\n");
    expect(res.binary).toBe(false);
    expect(res.truncated).toBe(false);
    expect(res.sizeBytes).toBe(20);
  });

  it("flags binary files instead of returning their bytes", async () => {
    const files = new WorkspaceFiles();
    const res = await files.read(root, "binary.bin");
    expect(res.binary).toBe(true);
    expect(res.content).toBe("");
  });

  it("truncates content above the read limit", async () => {
    const big = path.join(root, "big.txt");
    fs.writeFileSync(big, "a".repeat(FILE_READ_MAX_BYTES + 1_024));
    const files = new WorkspaceFiles();
    const res = await files.read(root, "big.txt");
    expect(res.truncated).toBe(true);
    expect(res.content).toHaveLength(FILE_READ_MAX_BYTES);
  });

  it("rejects escapes and directories", async () => {
    const files = new WorkspaceFiles();
    await expect(files.read(root, "../secret")).rejects.toThrow(/escapes the workspace/);
    await expect(files.read(root, "src")).rejects.toThrow(/not a regular file/);
  });
});

describe("WorkspaceFiles.savePaste", () => {
  it("writes pasted bytes under .laji/paste and reuses in-workspace source paths", async () => {
    const files = new WorkspaceFiles();
    // 真实 PNG 头带 NUL 字节，`binary` 判定正是靠它。
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const saved = await files.savePaste(root, [
      { name: "shot.png", mimeType: "image/png", dataBase64: png.toString("base64"), sourcePath: "" },
    ]);
    expect(saved.items).toHaveLength(1);
    expect(saved.items[0]?.path.startsWith(".laji/paste/")).toBe(true);
    expect(saved.items[0]?.binary).toBe(true);
    expect(fs.readFileSync(path.join(root, saved.items[0]!.path))).toEqual(png);

    const reused = await files.savePaste(root, [
      { name: "ignored", mimeType: "text/plain", dataBase64: "", sourcePath: path.join(root, "src/a.ts") },
    ]);
    expect(reused.items[0]?.path).toBe("src/a.ts");
    expect(reused.items[0]?.binary).toBe(false);
  });

  it("returns dropped directories as workspace candidates instead of writing empty attachments", async () => {
    const files = new WorkspaceFiles();
    const inside = await files.savePaste(root, [
      { name: "msg", mimeType: "", dataBase64: "", sourcePath: path.join(root, "src") },
    ]);
    expect(inside.items).toEqual([]);
    expect(inside.directories).toEqual([path.join(root, "src")]);
    expect(fs.existsSync(path.join(root, ".laji", "paste", "msg"))).toBe(false);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-drop-"));
    try {
      const dropped = await files.savePaste(root, [
        { name: "msg", mimeType: "", dataBase64: "", sourcePath: outside },
      ]);
      expect(dropped.items).toEqual([]);
      expect(dropped.directories).toEqual([outside]);
      expect(fs.readdirSync(path.join(root, ".laji", "paste"))).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("falls back to pasted bytes when the clipboard source path is unreadable", async () => {
    const files = new WorkspaceFiles();
    // 企业微信这类应用拷出的图片 / 视频卡片带的是虚拟或已消失的临时路径：
    // 路径读不到不是错误，粘贴时带上的字节才是真实内容。
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const saved = await files.savePaste(root, [
      {
        name: "wecom-shot.png",
        mimeType: "image/png",
        dataBase64: png.toString("base64"),
        sourcePath: path.join(root, "..", "wecom-virtual", "shot.png"),
      },
    ]);
    expect(saved.items).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, saved.items[0]!.path))).toEqual(png);

    await expect(
      files.savePaste(root, [
        {
          name: "ghost.png",
          mimeType: "image/png",
          dataBase64: "",
          sourcePath: path.join(root, "..", "wecom-virtual", "ghost.png"),
        },
      ]),
    ).rejects.toThrow(/not a readable file/);
  });

  it("writes the pasteboard bitmap when the clipboard file itself is gone", async () => {
    const files = new WorkspaceFiles();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const saved = await files.saveClipboardImage(root, png);
    expect(saved?.path.startsWith(".laji/paste/")).toBe(true);
    expect(saved?.path.endsWith(".png")).toBe(true);
    expect(fs.readFileSync(path.join(root, saved!.path))).toEqual(png);

    // 空位图 / 超上限（这里用大写占位宿主数组避免真的吃内存）直接返回 null，
    // 由渲染层报可操作的中文提示。
    expect(await files.saveClipboardImage(root, Buffer.alloc(0))).toBeNull();
  });

  it("snapshots clipboard files from outside the workspace", async () => {
    const files = new WorkspaceFiles();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "wecom-cache-"));
    const src = path.join(cacheDir, "frame.png");
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(4096, 7)]);
    fs.writeFileSync(src, bytes);
    try {
      const saved = await files.savePaste(root, [
        { name: "frame.png", mimeType: "image/png", dataBase64: "", sourcePath: src },
      ]);
      const abs = path.join(root, saved.items[0]!.path);
      // 粘贴是「拿走一份」：源文件（企业微信缓存）被改写、被清掉，附件都必须不变。
      fs.writeFileSync(src, Buffer.from("overwritten"));
      expect(fs.readFileSync(abs)).toEqual(bytes);
      fs.rmSync(src);
      expect(fs.readFileSync(abs)).toEqual(bytes);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("keeps a 中文 file name readable instead of masking it with underscores", async () => {
    const files = new WorkspaceFiles();
    const saved = await files.savePaste(root, [
      { name: "设计稿-首页 v2.png", mimeType: "image/png", dataBase64: Buffer.from("x").toString("base64"), sourcePath: "" },
      // 真不能用的是路径分隔符与 Windows 保留标点，它们仍然要换掉。
      { name: "a/b\\c:d*e?.txt", mimeType: "text/plain", dataBase64: Buffer.from("y").toString("base64"), sourcePath: "" },
    ]);
    expect(saved.items[0]?.name).toBe("设计稿-首页_v2.png");
    expect(saved.items[0]?.path).toBe(".laji/paste/设计稿-首页_v2.png");
    expect(saved.items[1]?.name).toBe("c_d_e_.txt");
  });

  it("caps a long 中文 name by bytes but keeps the extension", async () => {
    const files = new WorkspaceFiles();
    const saved = await files.savePaste(root, [
      { name: `${"文".repeat(200)}.md`, mimeType: "text/markdown", dataBase64: Buffer.from("z").toString("base64"), sourcePath: "" },
    ]);
    const name = saved.items[0]?.name ?? "";
    expect(name.endsWith(".md")).toBe(true);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(180);
    expect(name.startsWith("文文")).toBe(true);
  });

  it("says how big a rejected paste was and what to do instead", async () => {
    const files = new WorkspaceFiles();
    const oversized = Buffer.alloc(PASTE_MAX_BYTES + 1);
    await expect(
      files.savePaste(root, [
        { name: "clip.mp4", mimeType: "video/mp4", dataBase64: oversized.toString("base64"), sourcePath: "" },
      ]),
    ).rejects.toThrow(/clip\.mp4.*exceeds the 15\.0 MB paste limit.*drag the file in instead/);
  });
});

describe("WorkspaceFiles paste uploads", () => {
  it("streams chunks into .laji/paste and leaves no .part behind", async () => {
    const files = new WorkspaceFiles();
    const { uploadId } = await files.beginPasteUpload(root, { name: "wecom-video.mp4", mimeType: "video/mp4" });
    const head = Buffer.from("chunk-one\u0000", "utf8");
    const tail = Buffer.from("chunk-two", "utf8");
    expect((await files.appendPasteUpload(uploadId, head.toString("base64"))).receivedBytes).toBe(head.length);
    await files.appendPasteUpload(uploadId, tail.toString("base64"));
    const saved = await files.finishPasteUpload(root, uploadId);
    expect(saved.path.startsWith(".laji/paste/wecom-video")).toBe(true);
    expect(saved.binary).toBe(true);
    expect(fs.readFileSync(path.join(root, saved.path))).toEqual(Buffer.concat([head, tail]));
    const leftovers = fs.readdirSync(path.join(root, ".laji", "paste")).filter((n) => n.endsWith(".part"));
    expect(leftovers).toEqual([]);
  });

  it("drops the temp file on abort and rejects unknown uploads", async () => {
    const files = new WorkspaceFiles();
    const { uploadId } = await files.beginPasteUpload(root, { name: "half.png", mimeType: "image/png" });
    await files.appendPasteUpload(uploadId, Buffer.from([1, 2, 3]).toString("base64"));
    expect(await files.abortPasteUpload(uploadId)).toBe(true);
    expect(fs.readdirSync(path.join(root, ".laji", "paste"))).not.toContain(`.upload-${uploadId}.part`);
    await expect(files.appendPasteUpload(uploadId, "")).rejects.toThrow(/unknown paste upload/);
    await expect(files.finishPasteUpload(root, uploadId)).rejects.toThrow(/unknown paste upload/);
  });
});
