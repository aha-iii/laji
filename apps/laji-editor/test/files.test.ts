import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FILE_READ_MAX_BYTES, WorkspaceFiles, filePathCandidates, resolveInside, resolveReadablePath, toPosixRelative } from "../src/main/files";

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
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const saved = await files.savePaste(root, [
      { name: "shot.png", mimeType: "image/png", dataBase64: png.toString("base64"), sourcePath: "" },
    ]);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.path.startsWith(".laji/paste/")).toBe(true);
    expect(saved[0]?.binary).toBe(true);
    expect(fs.readFileSync(path.join(root, saved[0]!.path))).toEqual(png);

    const reused = await files.savePaste(root, [
      { name: "ignored", mimeType: "text/plain", dataBase64: "", sourcePath: path.join(root, "src/a.ts") },
    ]);
    expect(reused[0]?.path).toBe("src/a.ts");
    expect(reused[0]?.binary).toBe(false);
  });
});
