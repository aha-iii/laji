// 皮肤包加载器：目录扫描 / zip 安装 / 同 id 重装替换 / 删除。
//
// 这条链路是「特殊用户 zip 上传皮肤」的唯一入口，出错会静默退化成默认皮肤，
// 所以每个分支都要有断言（尤其替换后 CSS 必须是新内容、卸载后卡片消失）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deleteSkinPack, installSkinPack, listSkinPacks, readSkinCss, readSkinPreview } from "../src/main/skin-packs";
import { isValidSkinPackId, parseSkinPackManifest } from "../src/shared/skin-pack";

let userData: string;
let srcRoot: string;

function writePack(dir: string, manifest: unknown, css: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "skin.json"), JSON.stringify(manifest), "utf8");
  fs.writeFileSync(path.join(dir, "skin.css"), css, "utf8");
}

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "laji-userdata-"));
  srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "laji-src-"));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(srcRoot, { recursive: true, force: true });
});

describe("skin pack manifest", () => {
  it("accepts a minimal manifest and rejects path-shaped ids", () => {
    expect(parseSkinPackManifest({ id: "tianjige", name: "天机阁" })).toEqual({
      id: "tianjige",
      name: "天机阁",
      accents: [],
      description: undefined,
      skeleton: undefined,
      chrome: undefined,
    });
    expect(parseSkinPackManifest({ id: "../evil", name: "x" })).toBeNull();
    expect(parseSkinPackManifest({ id: "UPPER", name: "x" })).toBeNull();
    expect(parseSkinPackManifest({ id: "ok", name: "" })).toBeNull();
    expect(parseSkinPackManifest(null)).toBeNull();
    expect(isValidSkinPackId("a".repeat(64))).toBe(true);
    expect(isValidSkinPackId("a".repeat(65))).toBe(false);
  });

  it("parses optional skeleton and chrome declarations", () => {
    expect(
      parseSkinPackManifest({
        id: "tianjige",
        name: "天机阁",
        skeleton: "mystic",
        chrome: { color: "#1c1610", symbolColor: "#d4af37" },
      }),
    ).toMatchObject({ skeleton: "mystic", chrome: { color: "#1c1610", symbolColor: "#d4af37" } });
    // 骨架 id 形状约束 + chrome 颜色格式约束：非法值静默丢弃（走 default 骨架 / 主题兜底）
    expect(parseSkinPackManifest({ id: "x", name: "x", skeleton: "BAD SKELETON" })?.skeleton).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", chrome: { color: "red", symbolColor: "#fff" } })?.chrome).toBeUndefined();
  });

  it("accepts flat and subdirectory preview paths, rejects traversal or unknown extensions", () => {
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "preview.png" })?.preview).toBe("preview.png");
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "preview.svg" })?.preview).toBe("preview.svg");
    // 子目录相对路径合法（previews/ 等分类目录）。
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "sub/preview.png" })?.preview).toBe("sub/preview.png");
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "a/b/c/preview.webp" })?.preview).toBe("a/b/c/preview.webp");
    // 越界 / 绝对 / 反斜杠 / 空段仍拒绝。
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "../evil.png" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "/abs/preview.png" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "a//b.png" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "a\\b.png" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "C:/evil.png" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "preview.exe" })?.preview).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x", preview: "noext" })?.preview).toBeUndefined();
  });

  it("accepts a declared shell theme and drops unknown values", () => {
    expect(parseSkinPackManifest({ id: "x", name: "x", theme: "dark" })?.theme).toBe("dark");
    expect(parseSkinPackManifest({ id: "x", name: "x", theme: "light" })?.theme).toBe("light");
    expect(parseSkinPackManifest({ id: "x", name: "x", theme: "blue" })?.theme).toBeUndefined();
    expect(parseSkinPackManifest({ id: "x", name: "x" })?.theme).toBeUndefined();
  });

  it("resolves accentColors into full {bg,fg,accent} swatches and drops unknown keys", () => {
    // hex 主色简写 → 按 theme 派生 bg/fg。
    const dark = parseSkinPackManifest({ id: "x", name: "x", theme: "dark", accents: ["ink"], accentColors: { ink: "#ff86ae" } });
    expect(dark?.accentColors?.ink).toMatchObject({ bg: "color-mix(in srgb, #ff86ae 22%, #0c0a10)", accent: "#ff86ae" });
    // 三件套 → 未给的字段按主色补全。
    const full = parseSkinPackManifest({
      id: "x",
      name: "x",
      accents: ["sakura"],
      accentColors: { sakura: { bg: "#fff6f8", accent: "#e5698f" } },
    });
    expect(full?.accentColors?.sakura).toMatchObject({ bg: "#fff6f8", accent: "#e5698f" });
    expect(full?.accentColors?.sakura?.fg).toMatch(/^(#|color-mix)/);
    // 非成员键 / 非法 hex / 非法形状 → 静默丢弃。
    expect(
      parseSkinPackManifest({ id: "x", name: "x", accents: ["a"], accentColors: { ghost: "#123456" } })?.accentColors,
    ).toBeUndefined();
    expect(
      parseSkinPackManifest({ id: "x", name: "x", accents: ["a"], accentColors: { a: "red" } })?.accentColors,
    ).toBeUndefined();
  });

  it("keeps accent display names only for declared accents", () => {
    const m = parseSkinPackManifest({
      id: "x",
      name: "x",
      accents: ["calm", "aurora"],
      accentNames: { calm: " 深海静水 ", aurora: "极光午夜", ghost: "幽灵" },
    });
    // 非成员键丢弃，两端空白裁掉。
    expect(m?.accentNames).toEqual({ calm: "深海静水", aurora: "极光午夜" });
    // 全是非法值 → 不声明（配色卡回落变体 id）。
    expect(
      parseSkinPackManifest({ id: "x", name: "x", accents: ["a"], accentNames: { a: "  " } })?.accentNames,
    ).toBeUndefined();
  });
});

describe("skin pack installer", () => {
  it("installs from a directory and lists it", () => {
    const src = path.join(srcRoot, "pack");
    writePack(src, { id: "demo", name: "示例", accents: ["gold"], skeleton: "mystic" }, ':root[data-workbench-skin="demo"]{--x:1}');

    const res = installSkinPack(userData, src);
    expect(res).toEqual({ id: "demo", name: "示例", replaced: false });

    const cards = listSkinPacks(userData);
    expect(cards.map((c) => c.id)).toEqual(["demo"]);
    expect(cards[0]?.accents).toEqual(["gold"]);
    expect(cards[0]?.skeleton).toBe("mystic");
    expect(readSkinCss(userData, "demo")).toContain("--x:1");
  });

  it("serves the declared preview image as a data url and rejects unsafe or oversized ones", () => {
    const src = path.join(srcRoot, "withpreview");
    writePack(src, { id: "pv", name: "Pv", preview: "preview.svg" }, '/* css */');
    fs.writeFileSync(path.join(src, "preview.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    installSkinPack(userData, src);
    const cards = listSkinPacks(userData);
    expect(cards[0]?.preview).toBe("preview.svg");
    const url = readSkinPreview(userData, "pv");
    expect(url?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // 清单被手动改成带路径的名字：读取侧再次拦截
    const dir = path.join(userData, "skins", "pv");
    fs.writeFileSync(
      path.join(dir, "skin.json"),
      JSON.stringify({ id: "pv", name: "Pv", preview: "../escape.png" }),
    );
    expect(readSkinPreview(userData, "pv")).toBeNull();

    // 声明了但文件缺失：null，不抛错
    fs.writeFileSync(path.join(dir, "skin.json"), JSON.stringify({ id: "pv", name: "Pv", preview: "missing.png" }));
    expect(readSkinPreview(userData, "pv")).toBeNull();
  });

  it("re-uploading the same id replaces the old css (dynamic replace)", () => {
    const v1 = path.join(srcRoot, "v1");
    writePack(v1, { id: "demo", name: "示例" }, "/* v1 */");
    installSkinPack(userData, v1);
    expect(readSkinCss(userData, "demo")).toBe("/* v1 */");

    const v2 = path.join(srcRoot, "v2");
    writePack(v2, { id: "demo", name: "示例2" }, "/* v2 */");
    const res = installSkinPack(userData, v2);
    expect(res.replaced).toBe(true);
    expect(readSkinCss(userData, "demo")).toBe("/* v2 */");
    expect(listSkinPacks(userData)[0]?.name).toBe("示例2");
  });

  it("installs from a zip, tolerating a single wrapper folder", () => {
    const src = path.join(srcRoot, "zipsrc");
    const inner = path.join(src, "inner");
    writePack(inner, { id: "zipdemo", name: "Zip" }, "/* zip */");
    // 相对路径喂 tar：测试环境的 Git tar 会把 `C:\...` 当远程主机（生产走 System32 bsdtar 无此问题）
    execFileSync("tar", ["-a", "-c", "-f", "pack.zip", "."], { cwd: inner, stdio: "pipe", windowsHide: true });

    installSkinPack(userData, path.join(inner, "pack.zip"));
    expect(readSkinCss(userData, "zipdemo")).toBe("/* zip */");
  });

  it("rejects a pack without skin.css or with a bad manifest", () => {
    const noCss = path.join(srcRoot, "nocss");
    fs.mkdirSync(noCss, { recursive: true });
    fs.writeFileSync(path.join(noCss, "skin.json"), JSON.stringify({ id: "x", name: "X" }), "utf8");
    expect(() => installSkinPack(userData, noCss)).toThrow(/skin\.css/);

    const badId = path.join(srcRoot, "badid");
    writePack(badId, { id: "Bad Id", name: "X" }, "");
    expect(() => installSkinPack(userData, badId)).toThrow(/skin\.json/);
    // 失败的安装不留残包
    expect(listSkinPacks(userData)).toEqual([]);
  });

  it("deletes a pack and refuses path traversal ids", () => {
    const src = path.join(srcRoot, "pack");
    writePack(src, { id: "gone", name: "Gone" }, "/* x */");
    installSkinPack(userData, src);
    deleteSkinPack(userData, "gone");
    expect(listSkinPacks(userData)).toEqual([]);
    expect(readSkinCss(userData, "gone")).toBeNull();
    expect(() => deleteSkinPack(userData, "../escape")).toThrow(/invalid skin pack id/);
  });
});

describe("bundled skin packs", () => {
  it("marks packs that ship under resources/skins and leaves user installs unmarked", () => {
    // 自带包与自装包同居 userData/skins，UI 靠这个标记把它们分到内置组（不可卸载）；
    // 开发态没有 resources/skins（resourcesPath 为 undefined），标记不应误伤自装包。
    writePack(path.join(userData, "skins", "yoyo"), { id: "yoyo", name: "悠悠" }, "/* yoyo */");
    writePack(path.join(userData, "skins", "homebrew"), { id: "homebrew", name: "自装" }, "/* brew */");
    const resources = fs.mkdtempSync(path.join(os.tmpdir(), "laji-res-"));
    fs.mkdirSync(path.join(resources, "skins", "yoyo"), { recursive: true });
    Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
    try {
      const packs = listSkinPacks(userData);
      expect(packs.find((p) => p.id === "yoyo")?.bundled).toBe(true);
      expect(packs.find((p) => p.id === "homebrew")?.bundled).toBeUndefined();
    } finally {
      Reflect.deleteProperty(process, "resourcesPath");
      fs.rmSync(resources, { recursive: true, force: true });
    }
    // 无自带目录时一律不标
    expect(listSkinPacks(userData).every((p) => p.bundled === undefined)).toBe(true);
  });

  it("hides a leftover pack whose skin is now compiled into the app", () => {
    // 老版本把玻璃态当包装在 userData 里；迁成内置皮肤后同一份目录仍在，
    // 不跳过就会在设置页同时出现内置卡与包卡。
    writePack(path.join(userData, "skins", "glass"), { id: "glass", name: "玻璃态" }, "/* glass */");
    expect(listSkinPacks(userData).some((p) => p.id === "glass")).toBe(false);
  });
});
