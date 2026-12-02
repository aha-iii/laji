import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { parsePluginManifest, pluginManifestFileName } from "../src/shared/plugin-manifest";

const repoRoot = path.resolve(__dirname, "..", "..", "..");

// demo 套装已从 packs 移除；解析器的多贡献路径仍用等价内联清单盯住。
const demoManifest = `
[plugin]
id = "com.example.demo-assistant"
name = "Demo Assistant Bundle"
version = "1.0.0"
min_laji = "0.1.0"

[[contributions.skills]]
path = "skills/demo-meeting-prep/SKILL.md"

[[contributions.rules]]
path = "rules/demo-workshop.mdc"

[[contributions.experts]]
id = "demo-coach"
path = "experts/demo-coach.md"

[[contributions.context_layers]]
id = "demo-pack"
path = "context-layers/demo-pack.md"
`;

describe("parsePluginManifest", () => {
  it("parses a multi-contribution bundle manifest", () => {
    const m = parsePluginManifest(demoManifest);
    expect(m.plugin.id).toBe("com.example.demo-assistant");
    expect(m.plugin.name).toBe("Demo Assistant Bundle");
    expect(m.plugin.version).toBe("1.0.0");
    expect(m.contributions?.skills?.length).toBe(1);
    expect(m.contributions?.rules?.length).toBe(1);
    expect(m.contributions?.experts?.length).toBe(1);
    expect(m.contributions?.context_layers?.length).toBe(1);
    expect(m.contributions?.skills?.[0]?.path).toBe("skills/demo-meeting-prep/SKILL.md");
    expect(m.contributions?.experts?.[0]?.id).toBe("demo-coach");
  });

  it("rejects manifest without reverse-DNS id", () => {
    expect(() =>
      parsePluginManifest(`
[plugin]
id = "bad"
name = "X"
version = "1.0.0"
`),
    ).toThrow(/plugin\.id/);
  });

  it("rejects manifest without version", () => {
    expect(() =>
      parsePluginManifest(`
[plugin]
id = "com.example.test"
name = "X"
version = ""
`),
    ).toThrow(/plugin\.version/);
  });
});
