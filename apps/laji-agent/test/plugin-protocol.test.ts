import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { isValidPluginId, pluginAssetMime, resolvePluginAssetPath } from "../src/shared/plugin-asset-path";

// Mirrors a real install: `<installRoot>/<id>/<version>/`
const root = path.resolve("/plugins/dsh-whale-pond/1.2.0");

describe("resolvePluginAssetPath", () => {
  it("resolves a nested entry inside the plugin directory", () => {
    expect(resolvePluginAssetPath(root, "lib/client.js")).toBe(path.resolve(root, "lib/client.js"));
  });

  it("rejects parent-directory traversal", () => {
    expect(resolvePluginAssetPath(root, "../other/lib/client.js")).toBeNull();
    expect(resolvePluginAssetPath(root, "lib/../../client.js")).toBeNull();
  });

  it("rejects percent-encoded traversal", () => {
    expect(resolvePluginAssetPath(root, "%2e%2e/lib/client.js")).toBeNull();
    expect(resolvePluginAssetPath(root, "lib/%2E%2E/%2E%2E/client.js")).toBeNull();
  });

  it("rejects absolute paths and backslashes", () => {
    expect(resolvePluginAssetPath(root, "/etc/passwd.js")).toBeNull();
    expect(resolvePluginAssetPath(root, "lib\\client.js")).toBeNull();
  });

  it("rejects a path that climbs out of a nested directory", () => {
    expect(resolvePluginAssetPath(root, "lib/sub/../../../x.js")).toBeNull();
    expect(resolvePluginAssetPath(root, "lib/sub/../../other/x.js")).toBeNull();
  });

  it("does not let a sibling directory with a shared prefix through", () => {
    // `<root>-evil/x.js` must not be reachable from `<root>`
    expect(resolvePluginAssetPath(root, "../dsh-whale-pond-evil/x.js")).toBeNull();
  });

  it("rejects extensions outside the allowlist", () => {
    expect(resolvePluginAssetPath(root, "lib/client.html")).toBeNull();
    expect(resolvePluginAssetPath(root, "run.exe")).toBeNull();
    expect(resolvePluginAssetPath(root, "noext")).toBeNull();
  });
});

describe("isValidPluginId", () => {
  it("accepts the ids the registry uses", () => {
    expect(isValidPluginId("dsh-whale-pond")).toBe(true);
    expect(isValidPluginId("com.nerve.laji-pet")).toBe(true);
  });

  it("rejects ids that are not a single safe segment", () => {
    expect(isValidPluginId("..")).toBe(false);
    expect(isValidPluginId("a/b")).toBe(false);
    expect(isValidPluginId("")).toBe(false);
  });
});

describe("pluginAssetMime", () => {
  it("maps the types a plugin entry can reference", () => {
    expect(pluginAssetMime("lib/client.js")).toBe("text/javascript; charset=utf-8");
    expect(pluginAssetMime("skin.CSS")).toBe("text/css; charset=utf-8");
    expect(pluginAssetMime("a/b.svg")).toBe("image/svg+xml");
    expect(pluginAssetMime("bundle.exe")).toBeNull();
  });
});
