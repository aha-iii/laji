import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { parsePluginManifest, pluginManifestFileName } from "../src/shared/plugin-manifest";

const repoRoot = path.resolve(__dirname, "..", "..", "..");

// Prefer the local registry checkout. Source-only workspaces use the manifests
// from the releases pinned by packs/pluginhub/index.json, without fetching binaries.
function releaseManifest(id: string, version: string): string {
  const mirror = path.join(repoRoot, "plugin-registry", "plugins", id, pluginManifestFileName());
  return fs.existsSync(mirror) ? mirror : path.join(__dirname, "fixtures", id + "-" + version + ".toml");
}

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

  it("parses the laji-pet app contributions", () => {
    // 桌宠走 release 频道，包清单只在市场镜像里（packs/plugins/laji-pet 只有源码与产物）。
    const p = releaseManifest("laji-pet", "1.2.9");
    const m = parsePluginManifest(fs.readFileSync(p, "utf8"));
    // Three blocks: the packaged exe, the source-mode python entry, and the manager host.
    expect(m.contributions?.apps?.length).toBe(3);
    const app = m.contributions?.apps?.[0];
    expect(app?.id).toBe("laji-pet");
    expect(app?.command).toBe("${env:LAJI_PET_EXE}");
    expect(app?.autostart).toBe(true);
    expect(m.contributions?.apps?.[1]?.id).toBe("laji-pet-src");
    expect(m.contributions?.apps?.[1]?.command).toBe("${env:LAJI_PET_PYTHON}");
    expect(m.contributions?.apps?.[2]?.id).toBe("pet-manager-host");
    expect(m.contributions?.apps?.[2]?.command).toBe("${node}");
  });

  it("declares the kurocat pet app and its stdio MCP server", () => {
    const p = releaseManifest("kurocat", "5.1.3");
    const m = parsePluginManifest(fs.readFileSync(p, "utf8"));
    expect(m.plugin.id).toBe("com.nerve.kurocat");
    // 两条贡献都指向同一个 exe：本体常驻开窗，`--mcp` 模式只跑 stdio server。
    expect(m.contributions?.apps?.length).toBe(1);
    expect(m.contributions?.apps?.[0]?.command).toBe("${plugin}/bin/KuroCat.exe");
    expect(m.contributions?.apps?.[0]?.workdir).toBe("${plugin}/bin");
    const mcp = m.contributions?.mcp?.[0];
    expect(mcp?.transport).toBe("stdio");
    expect(mcp?.command).toBe("${plugin}/bin/KuroCat.exe");
    expect(mcp?.args).toEqual(["--mcp"]);
  });

  it("declares the skin a workbench contribution belongs to", () => {
    const p = path.join(repoRoot, "packs", "plugins", "dsh-whale-pond", pluginManifestFileName());
    const m = parsePluginManifest(fs.readFileSync(p, "utf8"));
    expect(m.plugin.id).toBe("com.nerve.dsh-whale-pond");
    const wb = m.contributions?.workbench?.[0];
    expect(wb?.entry).toBe("lib/client.js");
    // 装着层皮：清单声明的 skin 就是安装后要切过去的皮肤 id。
    expect(wb?.skin).toBe("whale-pond");
  });

  it("declares an embedded standalone client contribution", () => {
    const p = path.join(repoRoot, "packs", "plugins", "laji-zaomeng", pluginManifestFileName());
    const m = parsePluginManifest(fs.readFileSync(p, "utf8"));
    expect(m.plugin.id).toBe("com.nerve.zaomeng");
    const sa = m.contributions?.standalone?.[0];
    expect(sa?.id).toBe("zaomeng");
    expect(sa?.name).toBe("造梦 AI");
    expect(sa?.dir).toBe("standalone/${platform}");
    expect(sa?.entry).toBe("bin/zaomeng");
    expect(sa?.platform).toBe("darwin-arm64");
    expect(sa?.icon).toBe("sparkles");
  });

  it("declares a startup intro contribution", () => {
    const p = path.join(repoRoot, "packs", "plugins", "dsh-intro-video", pluginManifestFileName());
    const m = parsePluginManifest(fs.readFileSync(p, "utf8"));
    expect(m.plugin.id).toBe("com.nerve.dsh-intro-video");
    // 启动动画也是插件能力：装了才播，卸了就回到直接进主界面。
    expect(m.contributions?.intro).toEqual([{ id: "boot-video", title: "深海启动动画" }]);
  });

  it("rejects manifest without reverse-DNS id", () => {    expect(() =>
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

  it("ignores array-table markers inside comments", () => {
    const m = parsePluginManifest(`
# Documenting the format must not open a block: [[contributions.workbench]] here
[plugin]
id = "com.example.test"
name = "X"
version = "1.0.0"

[[contributions.workbench]]
id = "wb"
title = "T"
entry = "lib/client.js"
`);
    expect(m.contributions?.workbench).toEqual([{ id: "wb", title: "T", entry: "lib/client.js" }]);
  });
});
