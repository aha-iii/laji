import { describe, expect, it } from "vitest";

import { comparePluginVersions, isVersionNewer } from "../src/shared/plugin-version";

describe("comparePluginVersions", () => {
  it("orders numeric segments by value, not by string", () => {
    // 字符串比较会把 1.10 判成小于 1.9，而桌宠真的发到过 1.10 这种版本。
    expect(comparePluginVersions("1.10.0", "1.9.0")).toBe(1);
    expect(comparePluginVersions("1.9.0", "1.10.0")).toBe(-1);
  });

  it("treats a missing segment as zero", () => {
    expect(comparePluginVersions("1.2", "1.2.0")).toBe(0);
    expect(comparePluginVersions("1.2.1", "1.2")).toBe(1);
  });

  it("ignores a leading v and surrounding space", () => {
    expect(comparePluginVersions(" v0.4.2 ", "0.4.1")).toBe(1);
    expect(comparePluginVersions("V1.1.1", "1.1.1")).toBe(0);
  });

  it("ranks a prerelease below the release with the same numbers", () => {
    // 1.1.0-beta 装得早、发得晚，任何一边判反都会让用户装回 beta。
    expect(comparePluginVersions("1.1.0-beta.2", "1.1.0")).toBe(-1);
    expect(comparePluginVersions("1.1.0", "1.1.0-beta.2")).toBe(1);
  });

  it("reports equal for identical input", () => {
    expect(comparePluginVersions("2024.10", "2024.10")).toBe(0);
    expect(comparePluginVersions("1.1.1", "1.1.1")).toBe(0);
  });

  it("returns 0 instead of throwing on unparsable input", () => {
    // 市场里的版本号是作者手写的：拿不准就当相等（不提示更新），不能炸掉整个市场页。
    expect(comparePluginVersions("", "1.0.0")).toBe(0);
    expect(comparePluginVersions("1.0.0", "")).toBe(0);
    expect(comparePluginVersions("nightly", "nightly")).toBe(0);
  });
});

describe("isVersionNewer", () => {
  it("is true only when the market version is strictly newer", () => {
    expect(isVersionNewer("1.1.1", "1.1.0")).toBe(true);
    expect(isVersionNewer("1.1.0", "1.1.0")).toBe(false);
    // 本地自己装了个更新的版本：不能把它标成「可更新」，那是劝人降级。
    expect(isVersionNewer("1.1.0", "1.2.0")).toBe(false);
  });

  it("is false when either side is unknown", () => {
    // 还没装（installed 缺失）或条目没写版本，都不该出现「更新」按钮。
    expect(isVersionNewer("1.1.1", undefined)).toBe(false);
    expect(isVersionNewer(undefined, "1.1.0")).toBe(false);
    expect(isVersionNewer("", "1.1.0")).toBe(false);
  });
});
