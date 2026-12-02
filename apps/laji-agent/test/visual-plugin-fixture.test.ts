import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { parsePluginManifest } from "../src/shared/plugin-manifest";
import { pluginAssetMime, resolvePluginAssetPath } from "../src/shared/plugin-asset-path";

/** The acceptance sample: upstream dsh-whale-pond, unmodified, plus a Laji manifest. */
const fixtureDir = path.join(__dirname, "fixtures", "dsh-whale-pond");

describe("dsh-whale-pond fixture", () => {
  it("declares a workbench client entry that exists and is loadable", () => {
    const m = parsePluginManifest(fs.readFileSync(path.join(fixtureDir, "laji.plugin.toml"), "utf8"));
    expect(m.plugin.id).toBe("com.nerve.dsh-whale-pond");
    const wb = m.contributions?.workbench ?? [];
    expect(wb.length).toBe(1);
    expect(wb[0]?.entry).toBe("lib/client.js");
    expect(fs.existsSync(path.join(fixtureDir, wb[0]!.entry!))).toBe(true);
  });

  it("has a plugin id usable as the laji-plugin:// host", () => {
    const m = parsePluginManifest(fs.readFileSync(path.join(fixtureDir, "laji.plugin.toml"), "utf8"));
    const url = new URL(`laji-plugin://${m.plugin.id}/lib/client.js`);
    expect(url.host).toBe("com.nerve.dsh-whale-pond");
    expect(url.pathname).toBe("/lib/client.js");
  });

  it("serves the client module with a JavaScript content type", () => {
    const entry = resolvePluginAssetPath(fixtureDir, "lib/client.js");
    expect(entry).not.toBeNull();
    expect(pluginAssetMime(entry!)).toBe("text/javascript; charset=utf-8");
  });

  it("keeps the upstream client bundle free of DSH module requires", () => {
    // Category A ("self-contained") is what this channel supports. If the upstream
    // bundle ever starts calling `require(...)`, the shim cannot satisfy it and this
    // sample must be re-triaged rather than silently failing at runtime.
    const source = fs.readFileSync(path.join(fixtureDir, "lib/client.js"), "utf8");
    const calls = [...source.matchAll(/\brequire\s*\(/g)];
    expect(calls.length).toBe(0);
    // Upstream wraps its bundle in the DSH module-loader contract.
    expect(source.startsWith("window.__ModuleLoader__.load({")).toBe(true);
  });
});
