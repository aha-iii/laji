// 「作者独立版」判定：认仓库、挑 win 资产、找主程序。
//
// 这条通路存在的理由只有一个：有些 DSH 插件的宿主半 import 了 DSH 运行时才有的
// 包，硬装会立刻 ERR_MODULE_NOT_FOUND，而作者另发的独立版不依赖那些包。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { findStandaloneExecutable, pickWindowsZipAsset, readRepoSlug } from "../src/main/dsh-standalone";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "laji-standalone-"));
}

function write(root: string, rel: string, body = ""): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf8");
}

describe("readRepoSlug", () => {
  it("reads the shapes npm actually publishes", () => {
    const asString = tmp();
    write(asString, "package.json", JSON.stringify({ repository: "github:PC2005-cloud/dsh-pet" }));
    expect(readRepoSlug(asString)).toEqual({ owner: "PC2005-cloud", repo: "dsh-pet" });

    const asUrl = tmp();
    write(
      asUrl,
      "package.json",
      JSON.stringify({ repository: { type: "git", url: "git+https://github.com/PC2005-cloud/dsh-pet.git" } }),
    );
    expect(readRepoSlug(asUrl)).toEqual({ owner: "PC2005-cloud", repo: "dsh-pet" });

    const viaBugs = tmp();
    write(viaBugs, "package.json", JSON.stringify({ bugs: { url: "https://github.com/o/r/issues" } }));
    expect(readRepoSlug(viaBugs)).toEqual({ owner: "o", repo: "r" });
  });

  it("returns null instead of guessing a non-GitHub host", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ repository: "https://gitlab.com/o/r" }));
    expect(readRepoSlug(root)).toBeNull();
  });
});

describe("pickWindowsZipAsset", () => {
  const asset = (name: string, size = 200 * 1048576) => ({
    name,
    browser_download_url: `https://example.test/${name}`,
    size,
  });

  it("picks the win-x64 zip and ignores source archives", () => {
    const picked = pickWindowsZipAsset([
      {
        tag_name: "v0.4.9",
        html_url: "https://github.com/o/r/releases/tag/v0.4.9",
        draft: false,
        prerelease: false,
        assets: [asset("source.zip"), asset("dsh-pet-win-x64.zip")],
      },
    ]);
    expect(picked).toMatchObject({ tag: "v0.4.9", name: "dsh-pet-win-x64.zip" });
  });

  it("skips drafts and oversized zips", () => {
    expect(
      pickWindowsZipAsset([
        { tag_name: "v9", draft: true, assets: [asset("app-win-x64.zip")] },
        { tag_name: "v8", draft: false, assets: [asset("app-win-x64.zip", 900 * 1048576)] },
      ]),
    ).toBeNull();
  });

  it("falls back to a prerelease only when no stable release ships a binary", () => {
    const stable = { tag_name: "v1.0.0", prerelease: false, assets: [asset("app-linux-x64.tar.gz")] };
    const beta = { tag_name: "v1.1.0-beta", prerelease: true, assets: [asset("app-win-x64.zip")] };

    expect(pickWindowsZipAsset([stable, beta])).toMatchObject({ tag: "v1.1.0-beta" });
    expect(pickWindowsZipAsset([beta, { ...stable, assets: [asset("app-win-x64.zip")] }])).toMatchObject({
      tag: "v1.0.0",
    });
  });
});

describe("findStandaloneExecutable", () => {
  it("prefers the exe named after the plugin over bigger helpers", () => {
    const root = tmp();
    write(root, "dsh-pet-win-x64/dsh-pet.exe", "x".repeat(10));
    write(root, "dsh-pet-win-x64/payload-big.exe", "x".repeat(9999));
    write(root, "dsh-pet-win-x64/crashpad_handler.exe", "x".repeat(5000));

    expect(findStandaloneExecutable(root, "dsh.pet")).toBe(path.join("dsh-pet-win-x64", "dsh-pet.exe"));
  });

  it("falls back to the largest exe when no name matches", () => {
    const root = tmp();
    write(root, "app.exe", "x".repeat(10));
    write(root, "bin/main.exe", "x".repeat(4096));

    expect(findStandaloneExecutable(root, "unrelated.id")).toBe(path.join("bin", "main.exe"));
  });

  it("does not descend into an Electron resources dir or pick an uninstaller", () => {
    const root = tmp();
    write(root, "resources/app.exe", "x".repeat(9999));
    write(root, "unins000.exe", "x".repeat(8000));

    expect(findStandaloneExecutable(root, "x")).toBeNull();
  });
});
