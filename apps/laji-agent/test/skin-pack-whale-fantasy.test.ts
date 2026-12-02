// 自带样例包 whale-fantasy 的契约测试。
//
// 样例包是给人抄的模板：清单里写错一个字段、CSS 漏掉一个变体作用域，后来者照抄就会
// 踩同一个坑，而运行时只会静默退回默认皮肤。所以这里对「清单一→素材→CSS」整条链
// 做静态断言，不依赖 Electron。
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { isValidSkinPreviewName, parseSkinPackManifest, SKIN_PREVIEW_MAX_BYTES } from "../src/shared/skin-pack";

const PACK_DIR = path.resolve(__dirname, "../../../samples/skin-packs/whale-fantasy");
const PLUGIN_SKIN_DIR = path.resolve(
  __dirname,
  "../../../packs/plugins/dsh-skin-whale-fantasy/skin",
);
const SKIN_ID = "whale-fantasy";

function manifestFromDisk(): ReturnType<typeof parseSkinPackManifest> {
  const raw = JSON.parse(fs.readFileSync(path.join(PACK_DIR, "skin.json"), "utf8")) as unknown;
  return parseSkinPackManifest(raw);
}

function cssText(): string {
  return fs.readFileSync(path.join(PACK_DIR, "skin.css"), "utf8");
}

describe("bundled pack whale-fantasy", () => {
  it("parses into a manifest without falling back silently", () => {
    const manifest = manifestFromDisk();
    expect(manifest).not.toBeNull();
    if (manifest === null) return;

    expect(manifest.id).toBe(SKIN_ID);
    expect(manifest.name.length).toBeGreaterThan(0);
    // 深色包：theme 声明必须过校验，否则窗口外框会按亮色取字色。
    expect(manifest.theme).toBe("dark");
    // 不声明 skeleton：本包是纯 CSS 染色，跑内置 ChatView 骨架。
    expect(manifest.skeleton).toBeUndefined();
    expect(manifest.chrome).toEqual({ color: "#05070d", symbolColor: "#8fa8cc" });
  });

  it("gives every variant a palette entry and a default background", () => {
    const manifest = manifestFromDisk();
    if (manifest === null) throw new Error("manifest failed to parse");

    expect(manifest.accents.length).toBeGreaterThanOrEqual(4);
    // accentColors 的键必须都是 accents 成员，否则设置页色块点了没反应。
    for (const accent of manifest.accents) {
      expect(manifest.accentColors?.[accent]).toBeDefined();
    }
    expect(manifest.defaultAccent).toBe(manifest.accents[0]);
    const backgrounds = manifest.backgrounds ?? [];
    expect(backgrounds.length).toBeGreaterThanOrEqual(2);
    expect(backgrounds).toContain(manifest.defaultBackground);
    expect(manifest.preview).toBe("preview.svg");
  });

  it("ships every referenced image under the byte cap", () => {
    const manifest = manifestFromDisk();
    if (manifest === null) throw new Error("manifest failed to parse");

    const files = [manifest.preview ?? "", ...(manifest.backgrounds ?? [])];
    for (const file of files) {
      expect(isValidSkinPreviewName(file)).toBe(true);
      const abs = path.join(PACK_DIR, file);
      expect(fs.existsSync(abs), `${file} 不在包内`).toBe(true);
      expect(fs.statSync(abs).size).toBeLessThanOrEqual(SKIN_PREVIEW_MAX_BYTES);
    }
  });

  it("scopes every rule to the pack and leaves no upstream variable names", () => {
    const css = cssText();
    // 未加作用域的规则会污染其它皮肤：所有规则块前都必须是本包的选择器。
    const scopedBlocks = css.match(/:root\[data-workbench-skin="whale-fantasy"\]/g) ?? [];
    expect(scopedBlocks.length).toBeGreaterThan(10);
    expect(css).not.toContain("--vscode-");
    // 上游 DSH 的 --dsw-* 变量在我们这里没人消费，留着就是死代码。
    expect(css).not.toContain("--dsw-");

    for (const accent of ["abyss", "mint", "nebula", "coral"]) {
      expect(css).toContain(`[data-skin-accent="${accent}"]`);
      expect(css).toContain(`.nd-skin-accent[data-accent="${accent}"]`);
    }
  });

  // 市场插件包里带一份副本（安装时才落盘）：两份必须逐字节一致，否则用户装出来的
  // 皮肤与样例对不上，而测试只看样例就会全绿。
  it("keeps the market plugin's copy in sync with the sample pack", () => {
    const files = fs
      .readdirSync(PACK_DIR, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sample = fs.readFileSync(path.join(PACK_DIR, file));
      const shipped = fs.readFileSync(path.join(PLUGIN_SKIN_DIR, file));
      expect(shipped.equals(sample), `${file} 与插件包内副本不一致`).toBe(true);
    }
  });
});
