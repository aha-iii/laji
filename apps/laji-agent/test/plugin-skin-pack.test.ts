import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PluginStore } from "../src/main/plugin-store";
import { pluginsRegistryPath } from "../src/main/laji-paths";

/**
 * 皮肤插件：`skin/` 目录随包分发，安装时落到 `<userData>/skins/<id>/` 并绑定皮肤；
 * 卸载时连包一起删。市场里的 `com.nerve.dsh-skin-whale-fantasy` 就是这条路径。
 */
describe("PluginStore skin packs", () => {
  let root: string;
  let src: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  const appRoot = path.resolve(__dirname, "..", "..", "..", "apps", "laji-agent");

  const put = (base: string, rel: string, body: string) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };

  const makePack = (id: string, skinId: string, declaredSkin = skinId) => {
    put(
      src,
      "laji.plugin.toml",
      [
        "[plugin]",
        `id = "${id}"`,
        'name = "鲸落 · 未至之境"',
        'version = "1.0.0"',
        "",
        "[[contributions.workbench]]",
        `id = "${skinId}"`,
        `skin = "${declaredSkin}"`,
      ].join("\n"),
    );
    put(src, "skin/skin.json", JSON.stringify({ id: skinId, name: "鲸落 · 未至之境" }));
    put(src, "skin/skin.css", `:root[data-workbench-skin="${skinId}"]{}`);
  };

  const store = () =>
    new PluginStore(
      { appRoot, packaged: false, userDataDir: root },
      { list: () => [] } as never,
    );

  const readRegistry = () =>
    JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as {
      skinPacks?: Record<string, string>;
      workbenchSkin?: Record<string, string>;
      workbenchTrusted?: Record<string, boolean>;
      installed?: Record<string, { version?: string }>;
    };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-plugin-skin-"));
    src = path.join(root, "pack");
    prevConfig = process.env.LAJI_CONFIG_DIR;
    prevData = process.env.LAJI_DATA_DIR;
    delete process.env.LAJI_DATA_DIR;
    process.env.LAJI_CONFIG_DIR = root;
  });

  afterEach(() => {
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
    if (prevData === undefined) delete process.env.LAJI_DATA_DIR;
    else process.env.LAJI_DATA_DIR = prevData;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("installs the bundled skin/ directory and binds the skin", async () => {
    makePack("com.example.skin", "whale-fantasy");
    const res = await store().installFromPath(src);

    expect(res.skin).toBe("whale-fantasy");
    expect(fs.existsSync(path.join(root, "skins", "whale-fantasy", "skin.json"))).toBe(true);
    expect(readRegistry().skinPacks?.["com.example.skin"]).toBe("whale-fantasy");
    expect(readRegistry().workbenchSkin?.["com.example.skin"]).toBe("whale-fantasy");
  });

  it("removes the skin pack on uninstall", async () => {
    makePack("com.example.skin", "whale-fantasy");
    await store().installFromPath(src);

    const res = await store().uninstall("com.example.skin");
    expect(res.skin).toBe("whale-fantasy");
    expect(fs.existsSync(path.join(root, "skins", "whale-fantasy"))).toBe(false);
    expect(readRegistry().skinPacks?.["com.example.skin"]).toBeUndefined();
  });

  it("does not report the bound skin when a plain UI plugin is uninstalled", () => {
    // 界面插件也会在 workbenchSkin 里留一条绑定，但那是「装它时的当前皮肤」，不是它自带的皮：
    // 卸掉它不能把还在用那个皮肤的人切回默认皮肤（2026-11-02 小鲸鱼挂件卸载实测）。
    // 直接铺注册表：安装通道要网络/依赖，这里只验卸载对绑定的判读。
    const packDir = path.join(root, "plugins", "com.example.widget", "1.0.0");
    put(
      packDir,
      "laji.plugin.toml",
      [
        "[plugin]",
        'id = "com.example.widget"',
        'name = "小鲸鱼挂件"',
        'version = "1.0.0"',
        "",
        "[[contributions.workbench]]",
        'id = "widget"',
        'entry = "index.js"',
      ].join("\n"),
    );
    put(packDir, "index.js", "export function apply() {}");
    const record = (id: string, path: string, skin?: string) => ({
      [id]: {
        version: "1.0.0",
        path,
        installedAt: new Date().toISOString(),
        contributions: {
          skills: [],
          mcp: [],
          rules: [],
          context_layers: [],
          experts: [],
          workbench: [{ id: "widget", title: "", entry: "index.js", ...(skin ? { skin } : {}) }],
        },
      },
    });
    fs.writeFileSync(
      pluginsRegistryPath(),
      JSON.stringify({
        installed: record("com.example.widget", packDir),
        enabled: { "com.example.widget": true },
        workbenchTrusted: { "com.example.widget": true },
        workbenchSkin: { "com.example.widget": "tianjige" },
      }),
    );

    expect(store().uninstall("com.example.widget").skin).toBeNull();
    expect(readRegistry().workbenchSkin?.["com.example.widget"]).toBeUndefined();
  });

  it("still reports the declared skin of a plugin that provides one", () => {
    // 声明了 skin（如 whale-pond）的插件就是那个皮肤的外观层：卸它仍应回落默认皮肤。
    const packDir = path.join(root, "plugins", "com.example.provider", "1.0.0");
    put(packDir, "index.js", "export function apply() {}");
    fs.writeFileSync(
      pluginsRegistryPath(),
      JSON.stringify({
        installed: {
          "com.example.provider": {
            version: "1.0.0",
            path: packDir,
            installedAt: new Date().toISOString(),
            contributions: {
              skills: [],
              mcp: [],
              rules: [],
              context_layers: [],
              experts: [],
              workbench: [{ id: "whale-pond", title: "", entry: "index.js", skin: "whale-pond" }],
            },
          },
        },
        enabled: { "com.example.provider": true },
        workbenchTrusted: { "com.example.provider": true },
        workbenchSkin: { "com.example.provider": "whale-pond" },
      }),
    );

    expect(store().uninstall("com.example.provider").skin).toBe("whale-pond");
  });

  it("market hides whale-fantasy while its bundled pack remains installable from disk", async () => {
    const s = store();
    const view = await s.market(false);
    const entry = view.plugins.find((p) => p.id === "com.nerve.dsh-skin-whale-fantasy");
    expect(entry).toBeUndefined();

    const res = await s.installFromPath(path.resolve(appRoot, "../../packs/plugins/dsh-skin-whale-fantasy"));
    expect(res.skin).toBe("whale-fantasy");
    expect(fs.existsSync(path.join(root, "skins", "whale-fantasy", "skin.json"))).toBe(true);
  });

  it("rejects a pack whose skin id disagrees with the manifest", async () => {
    makePack("com.example.skin", "other-skin", "whale-fantasy");
    await expect(store().installFromPath(src)).rejects.toThrow(/skin pack id mismatch/);
  });

  it("repairs a plugin installed before skin packs were persisted", async () => {
    makePack("com.example.skin", "whale-fantasy");
    await store().installFromPath(src);
    // 模拟旧版本留下的注册表：插件装过，但皮肤从没落到 skins/。
    fs.rmSync(path.join(root, "skins"), { recursive: true, force: true });
    const doc = JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as Record<string, unknown>;
    delete doc.skinPacks;
    fs.writeFileSync(pluginsRegistryPath(), JSON.stringify(doc), "utf8");

    store().repairInstalledSkinPacks();
    expect(fs.existsSync(path.join(root, "skins", "whale-fantasy", "skin.json"))).toBe(true);
    expect(readRegistry().skinPacks?.["com.example.skin"]).toBe("whale-fantasy");

    // 幂等：再跑一次不改注册表。
    const before = fs.readFileSync(pluginsRegistryPath(), "utf8");
    store().repairInstalledSkinPacks();
    expect(fs.readFileSync(pluginsRegistryPath(), "utf8")).toBe(before);
  });

  it("reinstalls a bundled pack when the pack ships a newer version", async () => {
    const appRoot = path.join(root, "app");
    const packDir = path.join(appRoot, "packs", "plugins", "demo-skin");
    const writePack = (version: string, entry: boolean) => {
      put(
        packDir,
        "laji.plugin.toml",
        [
          "[plugin]",
          'id = "com.example.skin"',
          'name = "鲸落 · 未至之境"',
          `version = "${version}"`,
          "",
          "[[contributions.workbench]]",
          'id = "whale-fantasy"',
          ...(entry ? ['entry = "lib/client.js"'] : []),
          'skin = "whale-fantasy"',
        ].join("\n"),
      );
      put(packDir, "skin/skin.json", JSON.stringify({ id: "whale-fantasy", name: "鲸落 · 未至之境" }));
      put(packDir, "skin/skin.css", ':root[data-workbench-skin="whale-fantasy"]{}');
      if (entry) put(packDir, "lib/client.js", "window.__ModuleLoader__ = window.__ModuleLoader__;");
    };
    const bundled = () =>
      new PluginStore(
        { appRoot, packaged: false, userDataDir: root, autoloadIds: new Set(["com.example.skin"]) },
        { list: () => [] } as never,
      );

    writePack("1.0.0", false);
    await bundled().ensureBundledPlugins();
    expect(readRegistry().installed?.["com.example.skin"]?.version).toBe("1.0.0");

    // 新包多了一个动态层入口：旧安装不重装就永远拿不到它。
    writePack("1.1.0", true);
    await bundled().ensureBundledPlugins();
    const reg = readRegistry();
    expect(reg.installed?.["com.example.skin"]?.version).toBe("1.1.0");
    expect(reg.workbenchTrusted?.["com.example.skin"]).toBe(true);
  });
});
