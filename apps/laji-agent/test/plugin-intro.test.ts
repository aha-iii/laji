import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PluginStore } from "../src/main/plugin-store";
import { pluginsRegistryPath } from "../src/main/laji-paths";

/**
 * 启动动画是「可装可卸的插件能力」，不是写死的启动步骤、也不是预装包：
 * 用户在创意工坊装了声明 `[[contributions.intro]]` 的插件才播，没装 / 卸掉都不播。
 */
describe("PluginStore startup intro", () => {
  let root: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  const appRoot = path.resolve(__dirname, "..", "..", "..", "apps", "laji-agent");

  const write = (doc: unknown) => {
    fs.mkdirSync(path.dirname(pluginsRegistryPath()), { recursive: true });
    fs.writeFileSync(pluginsRegistryPath(), JSON.stringify(doc, null, 2));
  };

  const store = () =>
    new PluginStore({ appRoot, packaged: false }, { list: () => [] } as never);

  const introRecord = () => ({
    installed: {
      "com.nerve.dsh-intro-video": {
        version: "1.0.0",
        path: path.join(root, "plugins", "com.nerve.dsh-intro-video", "1.0.0"),
        installedAt: "2026-01-01T00:00:00.000Z",
        contributions: {
          skills: [],
          mcp: [],
          rules: [],
          experts: [],
          context_layers: [],
          workbench: [],
          intro: ["boot-video"],
        },
      },
    },
    enabled: { "com.nerve.dsh-intro-video": true },
    intro: { "com.nerve.dsh-intro-video": "boot-video" },
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-intro-plugin-"));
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

  it("does not play when no intro plugin is installed", () => {
    write({ installed: {}, enabled: {} });
    expect(store().shouldPlayStartupIntro({})).toBe(false);
  });

  it("ignores a stale introEnabled flag left by an old build", () => {
    // 旧版卸载会把 `introEnabled` 置 false，安装过又回退的库可能停在 true；
    // 没有装着任何 intro 插件时这个字段不构成「该播」的理由。
    write({ installed: {}, enabled: {}, intro: {}, introEnabled: true });
    expect(store().shouldPlayStartupIntro({})).toBe(false);
  });

  it("plays while the intro plugin is installed", () => {
    write(introRecord());
    expect(store().shouldPlayStartupIntro({})).toBe(true);
  });

  it("stops once the user uninstalled it", () => {
    write({ ...introRecord(), intro: {} });
    expect(store().shouldPlayStartupIntro({})).toBe(false);
  });

  it("stops when the plugin is installed but disabled", () => {
    const doc = introRecord();
    doc.enabled["com.nerve.dsh-intro-video"] = false;
    write(doc);
    expect(store().shouldPlayStartupIntro({})).toBe(false);
  });

  it("still honours the env kill switch", () => {
    write(introRecord());
    expect(store().shouldPlayStartupIntro({ LAJI_SKIP_INTRO: "1" })).toBe(false);
  });

  it("does not seed the bundled intro plugin on first launch", () => {
    write({ installed: {}, enabled: {} });
    store().ensureBundledPlugins();
    const doc = JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as {
      installed: Record<string, { contributions?: { intro?: string[] } }>;
      intro?: Record<string, string>;
    };
    // 启动动画只能由用户从市场装；随包预装等于替他做了这个决定。
    expect(Object.keys(doc.installed)).not.toContain("com.nerve.dsh-intro-video");
    expect(doc.intro ?? {}).toEqual({});
  });

  it("seeds no bundled pack on first launch", async () => {
    write({ installed: {}, enabled: {} });
    await store().ensureBundledPlugins();
    const doc = JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as {
      installed: Record<string, unknown>;
    };
    // 2.0.2 起内置播种白名单为空：任务中心、皮肤、pet-hands 全由用户从市场装。
    expect(Object.keys(doc.installed)).toEqual([]);
  });

  it("does not resurrect a pack the user uninstalled", () => {
    write({ installed: {}, enabled: {}, intro: {}, dismissed: { "com.nerve.dsh-intro-video": true } });
    store().ensureBundledPlugins();
    const doc = JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as {
      installed: Record<string, unknown>;
    };
    expect(doc.installed["com.nerve.dsh-intro-video"]).toBeUndefined();
  });
});
