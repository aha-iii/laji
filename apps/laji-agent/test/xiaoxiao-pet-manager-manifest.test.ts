// 一次性验证：真实 parsePluginManifest 能解析 xiaoxiao-pet-manager 的清单。
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

import { parsePluginManifest } from "../src/shared/plugin-manifest";

describe("xiaoxiao-pet-manager bundle manifest", () => {
  it("parses workbench entry + app host", () => {
    const file = path.join(__dirname, "..", "..", "..", "packs", "plugins", "xiaoxiao-pet-manager", "laji.plugin.toml");
    const m = parsePluginManifest(fs.readFileSync(file, "utf8"));
    expect(m.plugin.id).toBe("com.nerve.xiaoxiao-pet-manager");
    expect(m.contributions?.workbench).toEqual([
      { id: "xiaoxiao-pet-manager", title: "小小桌宠管理面板", entry: "lib/client.js" },
    ]);
    expect(m.contributions?.apps?.[0]?.command).toBe("${node}");
    expect(m.contributions?.apps?.[0]?.args).toEqual(["lib/host.mjs"]);
  });
});
