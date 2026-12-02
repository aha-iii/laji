import { describe, expect, it } from "vitest";

import { releaseAssetFor } from "../src/main/plugin-hub";
import {
  currentPluginPlatform,
  declaredPlatforms,
  pickPlatformAsset,
  pluginPlatformKey,
  PLUGIN_PLATFORM_KEYS,
} from "../src/shared/plugin-platform";

describe("pluginPlatformKey", () => {
  it("maps node's platform/arch onto catalog keys", () => {
    expect(pluginPlatformKey("win32", "x64")).toBe("win-x64");
    expect(pluginPlatformKey("win32", "arm64")).toBe("win-arm64");
    expect(pluginPlatformKey("darwin", "arm64")).toBe("mac-arm64");
    expect(pluginPlatformKey("darwin", "x64")).toBe("mac-x64");
    expect(pluginPlatformKey("linux", "x64")).toBe("linux-x64");
    expect(pluginPlatformKey("linux", "arm64")).toBe("linux-arm64");
  });

  it("returns null for archs no build script targets", () => {
    expect(pluginPlatformKey("freebsd", "x64")).toBeNull();
    expect(pluginPlatformKey("linux", "ia32")).toBeNull();
  });

  it("resolves the running process to a known key", () => {
    const here = currentPluginPlatform();
    expect(here !== null && PLUGIN_PLATFORM_KEYS.includes(here)).toBe(true);
  });
});

describe("pickPlatformAsset", () => {
  const assets = { "win-x64": "pet-win.zip", "mac-arm64": "pet-mac-arm64.zip" };

  it("picks the entry for this platform only", () => {
    expect(pickPlatformAsset(assets, "mac-arm64")).toEqual({ key: "mac-arm64", asset: "pet-mac-arm64.zip" });
    expect(pickPlatformAsset(assets, "win-x64")?.asset).toBe("pet-win.zip");
  });

  it("does not fall back to another platform's build", () => {
    // 这是「装了没用」的根因：以前只有单一 asset，别的系统的包也会被装上。
    expect(pickPlatformAsset(assets, "linux-x64")).toBeNull();
    expect(pickPlatformAsset(assets, null)).toBeNull();
    expect(pickPlatformAsset(undefined, "mac-arm64")).toBeNull();
  });

  it("tolerates hand-written key spellings", () => {
    const loose = { "macOS-arm64": "a.zip", "Darwin_x86_64": "b.zip", "windows/amd64": "c.zip" };
    expect(pickPlatformAsset(loose, "mac-arm64")?.asset).toBe("a.zip");
    expect(pickPlatformAsset(loose, "mac-x64")?.asset).toBe("b.zip");
    expect(pickPlatformAsset(loose, "win-x64")?.asset).toBe("c.zip");
    expect(declaredPlatforms(loose)).toEqual(["win-x64", "mac-arm64", "mac-x64"]);
  });

  it("ignores empty file names instead of installing a blank url", () => {
    expect(pickPlatformAsset({ "mac-arm64": "   " }, "mac-arm64")).toBeNull();
  });
});

describe("releaseAssetFor", () => {
  const mine = currentPluginPlatform() ?? "win-x64";
  const other = PLUGIN_PLATFORM_KEYS.find((k) => k !== mine) ?? "linux-x64";

  it("uses the assets table when present, ignoring the legacy asset field", () => {
    const spec = {
      type: "release" as const,
      owner: "o",
      repo: "r",
      tag: "v1.0.0",
      asset: "legacy.zip",
      assets: { [mine]: "mine.zip", [other]: "other.zip" },
    };
    expect(releaseAssetFor(spec).asset).toBe("mine.zip");
    expect(releaseAssetFor(spec).key).toBe(mine);
  });

  it("explains the gap when only other platforms were published", () => {
    const spec = {
      type: "release" as const,
      owner: "o",
      repo: "r",
      tag: "v1.0.0",
      assets: { [other]: "other.zip" },
    };
    const out = releaseAssetFor(spec);
    expect(out.asset).toBe("");
    expect(out.gap).toContain(other);
    expect(out.gap).toContain(mine);
  });

  it("keeps the single-asset legacy rows working", () => {
    expect(releaseAssetFor({ type: "release", asset: "only.zip" }).asset).toBe("only.zip");
    expect(releaseAssetFor({ type: "release" }).gap).toContain("发布安装包");
  });
});
