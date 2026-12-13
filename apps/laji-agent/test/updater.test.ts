// The update feed is classified before electron-updater is loaded, so a build
// without a real feed disables updates with a readable reason instead of failing
// on the first check. `app-update.yml` is the source of truth (electron-updater 6
// deprecated `autoUpdater.getFeedURL()`, which answers with a notice string).

import { describe, expect, it } from "vitest";

import { DEFAULT_UPDATE_FEED, feedProblem, fileOf, isSignatureValidationError, parseUpdateFeedUrl } from "../src/main/updater";

describe("DEFAULT_UPDATE_FEED", () => {
  // 与 electron-builder 的 `${os}` 对齐：写死某一平台的通道，另一个平台上启动检查就是 404。
  it("targets the channel of the platform it runs on", () => {
    const os = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";
    expect(DEFAULT_UPDATE_FEED).toBe(`https://www.ahatec.com.cn/laji/${os}`);
    expect(feedProblem(DEFAULT_UPDATE_FEED)).toBeNull();
  });
});

describe("parseUpdateFeedUrl", () => {
  it("reads the url electron-builder writes", () => {
    const yaml = ["provider: generic", "url: https://downloads.example.com/laji/win", "updaterCacheDirName: laji-desktop-updater", ""].join("\n");
    expect(parseUpdateFeedUrl(yaml)).toBe("https://downloads.example.com/laji/win");
  });

  it("handles quotes, CRLF and a missing or empty key", () => {
    expect(parseUpdateFeedUrl('provider: generic\r\nurl: "https://a.example/b"\r\n')).toBe("https://a.example/b");
    expect(parseUpdateFeedUrl("provider: generic\n")).toBeNull();
    expect(parseUpdateFeedUrl("url:\n")).toBeNull();
    expect(parseUpdateFeedUrl("")).toBeNull();
  });
});

describe("feedProblem", () => {
  it("accepts an absolute http(s) feed", () => {
    expect(feedProblem("https://downloads.example.com/laji/win")).toBeNull();
    expect(feedProblem("http://10.0.0.5:8080/laji/win")).toBeNull();
  });

  it("names the reason for every unusable feed", () => {
    expect(feedProblem(null)).toContain("app-update.yml");
    expect(feedProblem("https://updates.example.invalid/laji/win")).toContain("placeholder");
    expect(feedProblem("/laji/win")).toContain("absolute http(s) URL");
    expect(feedProblem("ftp://downloads.example.com/laji")).toContain("absolute http(s) URL");
    // The string electron-updater's deprecated getFeedURL() returns must not pass as a feed.
    expect(feedProblem("Deprecated. Do not use it.")).toContain("absolute http(s) URL");
  });
});

describe("fileOf", () => {
  const macInfo = {
    files: [
      { url: "Laji-2.2.3-x64-mac.zip", sha512: "sha-x64", size: 100 },
      { url: "Laji-2.2.3-arm64-mac.zip", sha512: "sha-arm64", size: 200 },
      { url: "Laji-2.2.3-arm64.dmg", sha512: "sha-dmg", size: 300 },
    ],
  };

  it("picks arm64 zip on darwin/arm64 and ignores dmg", () => {
    const f = fileOf(macInfo, "https://www.ahatec.com.cn/laji/mac", "darwin", "arm64");
    expect(f?.fileName).toBe("Laji-2.2.3-arm64-mac.zip");
    expect(f?.size).toBe(200);
  });

  it("picks non-arm64 zip on darwin/x64", () => {
    const f = fileOf(macInfo, "https://www.ahatec.com.cn/laji/mac", "darwin", "x64");
    expect(f?.fileName).toBe("Laji-2.2.3-x64-mac.zip");
    expect(f?.size).toBe(100);
  });

  it("picks exe on win32", () => {
    const winInfo = {
      files: [
        { url: "Laji-2.2.3.zip", sha512: "sha-zip", size: 100 },
        { url: "Laji-Setup-2.2.3.exe", sha512: "sha-exe", size: 200 },
      ],
    };
    const f = fileOf(winInfo, "https://www.ahatec.com.cn/laji/win", "win32", "x64");
    expect(f?.fileName).toBe("Laji-Setup-2.2.3.exe");
  });
});

describe("isSignatureValidationError", () => {
  it("recognizes Squirrel.Mac code signature rejection messages", () => {
    expect(
      isSignatureValidationError(
        "Code signature at URL file:///Users/test/Library/Caches/ShipIt/Laji.app did not pass validation: code failed to satisfy specified code requirement(s)",
      ),
    ).toBe(true);
    expect(isSignatureValidationError("代码未能满足指定的代码要求")).toBe(true);
  });

  it("does not match ordinary network errors", () => {
    expect(isSignatureValidationError("net::ERR_PROXY_CONNECTION_FAILED")).toBe(false);
    expect(isSignatureValidationError("HTTP 502 for https://example.com/app.zip")).toBe(false);
  });
});
