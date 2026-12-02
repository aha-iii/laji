import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PluginStore } from "../src/main/plugin-store";
import { pluginsRegistryPath } from "../src/main/laji-paths";

/**
 * 详情弹层要按「名字 + 一句话」逐条列出插件带来的东西，卡片上的计数不够用：
 * `list()` 必须从包内文件读出每个贡献的名字与描述，读不到才退回 id。
 */
describe("PluginStore contribution items", () => {
  let root: string;
  let packDir: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  const appRoot = path.resolve(__dirname, "..", "..", "..", "apps", "laji-agent");

  const put = (rel: string, body: string) => {
    const file = path.join(packDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };

  const manifest = (extra = "") =>
    [
      "[plugin]",
      'id = "com.example.whale-pond"',
      'name = "鲸鱼池"',
      'version = "1.2.0"',
      'description = "把鲸鱼放进侧边栏"',
      "",
      "[[contributions.skills]]",
      'path = "skills/whale-watch/SKILL.md"',
      "",
      "[[contributions.experts]]",
      'id = "whale-biologist"',
      'path = "experts/whale-biologist.md"',
      "",
      "[[contributions.rules]]",
      'path = "rules/whale_pool.md"',
      extra,
    ].join("\n");

  const writeRegistry = () => {
    fs.mkdirSync(path.dirname(pluginsRegistryPath()), { recursive: true });
    fs.writeFileSync(
      pluginsRegistryPath(),
      JSON.stringify(
        {
          installed: {
            "com.example.whale-pond": {
              version: "1.2.0",
              path: packDir,
              installedAt: "2026-01-01T00:00:00.000Z",
              contributions: { skills: ["whale-watch"], mcp: [], rules: ["whale-pool"], experts: ["whale-biologist"] },
            },
          },
          enabled: { "com.example.whale-pond": true },
        },
        null,
        2,
      ),
    );
  };

  const store = () => new PluginStore({ appRoot, packaged: false }, { list: () => [] } as never);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-plugin-items-"));
    packDir = path.join(root, "plugins", "com.example.whale-pond", "1.2.0");
    prevConfig = process.env.LAJI_CONFIG_DIR;
    prevData = process.env.LAJI_DATA_DIR;
    delete process.env.LAJI_DATA_DIR;
    process.env.LAJI_CONFIG_DIR = root;
    fs.mkdirSync(packDir, { recursive: true });
  });

  afterEach(() => {
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
    if (prevData === undefined) delete process.env.LAJI_DATA_DIR;
    else process.env.LAJI_DATA_DIR = prevData;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names every contribution from the pack's frontmatter", () => {
    fs.writeFileSync(path.join(packDir, "laji.plugin.toml"), manifest());
    put("skills/whale-watch/SKILL.md", "---\nname: whale-watch\ndescription: 盯鲸鱼出没\n---\n\n正文\n");
    put("experts/whale-biologist.md", "---\nname: 鲸类学家\ndescription: 解释鲸鱼行为\n---\n");
    put("rules/whale_pool.md", "---\ndescription: 池子里永远有一头鲸\n---\n");
    writeRegistry();

    const card = store().list().plugins[0]!;
    expect(card.items).toHaveLength(3);
    expect(card.items).toEqual([
      { kind: "skill", name: "whale-watch", description: "盯鲸鱼出没", ref: "skills/whale-watch/SKILL.md" },
      { kind: "expert", name: "鲸类学家", description: "解释鲸鱼行为", ref: "whale-biologist" },
      { kind: "rule", name: "whale pool", description: "池子里永远有一头鲸", ref: "rules/whale_pool.md" },
    ]);
  });

  it("keeps the declared ids when a contributed file is missing", () => {
    fs.writeFileSync(path.join(packDir, "laji.plugin.toml"), manifest());
    writeRegistry();

    const card = store().list().plugins[0]!;
    const byKind = Object.fromEntries(card.items.map((i) => [i.kind, i]));
    expect(byKind.expert!.name).toBe("whale-biologist");
    expect(byKind.expert!.description).toBe("");
    expect(byKind.skill!.name).toBe("whale-watch");
    expect(byKind.rule!.name).toBe("whale pool");
  });
});
