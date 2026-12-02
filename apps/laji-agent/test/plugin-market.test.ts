import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { listBundledPluginPacks, pluginPackCandidates, pluginPackRoot } from "../src/main/plugin-market";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appRoot = path.join(repoRoot, "apps", "desktop");
const packsRoot = path.join(repoRoot, "packs", "plugins");

describe("pluginPackRoot", () => {
  const prev = process.env.LAJI_DEV_REPO;

  afterEach(() => {
    if (prev === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prev;
  });

  it("finds packs/plugins relative to app root in repo checkout", () => {
    expect(fs.existsSync(packsRoot)).toBe(true);
    expect(pluginPackRoot(appRoot, false)).toBe(packsRoot);
  });

  it("uses LAJI_DEV_REPO when app runs from dev sync copy", () => {
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    process.env.LAJI_DEV_REPO = repoRoot;
    expect(pluginPackRoot(fakeApp, false)).toBe(packsRoot);
  });

  it("no longer ships the demo bundle", () => {
    process.env.LAJI_DEV_REPO = repoRoot;
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    const roots = pluginPackCandidates(fakeApp, false).filter((r) => fs.existsSync(r));
    const packs = listBundledPluginPacks(roots);
    expect(packs.has("com.nerve.demo-assistant")).toBe(false);
  });

  it("keeps the whale-pond skin plugin in the market after uninstall", () => {
    // 用户视角：卸载后它必须回到「可安装」的市场列表，而不是凭空消失。
    // 内置包扫描不依赖安装目录，所以刚卸掉的包仍能被列出来重装。
    const packs = listBundledPluginPacks(pluginPackCandidates(appRoot, false).filter((r) => fs.existsSync(r)));
    const pack = packs.get("com.nerve.dsh-whale-pond");
    expect(pack?.dir).toBe(path.join(packsRoot, "dsh-whale-pond"));
  });

  it("lists the startup-intro plugin so it can be uninstalled from the market", () => {
    const packs = listBundledPluginPacks(pluginPackCandidates(appRoot, false).filter((r) => fs.existsSync(r)));
    const pack = packs.get("com.nerve.dsh-intro-video");
    expect(pack?.dir).toBe(path.join(packsRoot, "dsh-intro-video"));
  });

  it("still finds packs when a branded dev exe reports isPackaged with no resources/packs", () => {
    // 品牌化 dev exe 会上报 isPackaged=true，而 electron 的 resources 里只有
    // default_app.asar；包实际在 dev 镜像根旁的 packs/。这里钉住这条回落。
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "laji-dev-mirror-"));
    const mirrorApp = path.join(tmp, "apps", "laji-agent");
    const packDir = path.join(tmp, "packs", "plugins", "dsh-intro-video");
    fs.mkdirSync(mirrorApp, { recursive: true });
    fs.mkdirSync(packDir, { recursive: true });
    fs.copyFileSync(
      path.join(packsRoot, "dsh-intro-video", "laji.plugin.toml"),
      path.join(packDir, "laji.plugin.toml"),
    );
    const resources = path.join(tmp, "resources");
    fs.mkdirSync(resources, { recursive: true });

    const prevRepo = process.env.LAJI_DEV_REPO;
    const prevResources = process.resourcesPath;
    delete process.env.LAJI_DEV_REPO;
    Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
    try {
      const roots = pluginPackCandidates(mirrorApp, true).filter((r) => fs.existsSync(r));
      expect(listBundledPluginPacks(roots).has("com.nerve.dsh-intro-video")).toBe(true);
    } finally {
      Object.defineProperty(process, "resourcesPath", { value: prevResources, configurable: true });
      if (prevRepo !== undefined) process.env.LAJI_DEV_REPO = prevRepo;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
