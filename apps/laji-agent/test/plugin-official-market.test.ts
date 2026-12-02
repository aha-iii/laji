import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parsePluginManifest } from "../src/shared/plugin-manifest";
import { PluginStore } from "../src/main/plugin-store";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appRoot = path.join(repoRoot, "apps", "desktop");
const catalogPath = path.join(repoRoot, "packs", "pluginhub", "index.json");
const packsRoot = path.join(repoRoot, "packs", "plugins");

const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
  hidden?: string[];
  plugins: Array<{ id: string; version?: string; install?: { type?: string; path?: string } }>;
};

/** 拷贝超过这个体积的内置包不进测试：`aboutme-pets` 素材 1.3 GB，拷一次几十秒。 */
const COPY_LIMIT_BYTES = 120 * 1024 * 1024;

const cleanups: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-official-market-"));
  cleanups.push(dir);
  return dir;
}

function dirSize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

/** 安装后的插件目录（`plugins/<id>/<version>/`）——版本号由清单决定，所以扫一层。 */
function installedDir(root: string, id: string): string | null {
  const base = path.join(root, "plugins", id);
  if (!fs.existsSync(base)) return null;
  const versions = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  return versions.length === 1 ? path.join(base, versions[0]!.name) : null;
}

/** `${plugin}` 换成安装目录；`${env:X}` / `${node}` / `${python}` 留占位，调用侧跳过。 */
function expand(template: string, pluginDir: string): string {
  return template.replaceAll("${plugin}", pluginDir);
}

const rows = (catalog.plugins ?? []).filter((row) => {
  // hidden 的行在安装侧同样被拦（catalogHiddenIds），装不了是设计行为，这里不测。
  if (catalog.hidden?.includes(row.id)) return false;
  if (row.install?.type !== "github") return false;
  const bundled = path.join(packsRoot, path.basename(row.install.path ?? ""));
  return fs.existsSync(path.join(bundled, "laji.plugin.toml"));
});

afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LAJI_CONFIG_DIR;
  delete process.env.LAJI_DEV_REPO;
});

describe("official market: 装完的目录里声明的文件都得在", () => {
  it("covers the packaged rows", () => {
    // 官方目录里除桌宠（release）外的行都随包内置，装它们不该碰网络；
    // hidden 的 4 行在安装侧被拦，不进这份名单。
    expect(rows.length).toBeGreaterThanOrEqual(3);
  });

  for (const row of rows) {
    const bundledDir = path.join(packsRoot, path.basename(row.install?.path ?? ""));
    const manifest = parsePluginManifest(fs.readFileSync(path.join(bundledDir, "laji.plugin.toml"), "utf8"));
    const contrib = manifest.contributions ?? {};
    const hasDeps = (manifest.dependencies ?? []).length > 0;
    const size = dirSize(bundledDir);

    // 依赖会真装（winget / pip），体积大的拷贝会拖慢套件：这两种留给人工验收。
    const skipReason = hasDeps
      ? "declares [[dependencies]]: 安装会触发 winget/pip"
      : size > COPY_LIMIT_BYTES
        ? `pack is ${(size / 1024 / 1024).toFixed(0)} MB`
        : null;

    it.skipIf(skipReason !== null)(`${row.id}: contributes exactly what the manifest says`, async () => {
      const root = tmp();
      process.env.LAJI_CONFIG_DIR = root;
      process.env.LAJI_DEV_REPO = repoRoot;

      const store = new PluginStore({ appRoot, packaged: false, userDataDir: root }, { list: () => [] } as never);
      const result = await store.install(row.id);
      expect(result.enabled).toBe(true);

      const dest = installedDir(root, row.id);
      expect(dest).not.toBeNull();
      // 清单必须原样落地：转换器重写过它，就等于丢掉 apps / workbench。
      expect(fs.existsSync(path.join(dest!, "laji.plugin.toml"))).toBe(true);

      // skills 声明的路径要存在，否则界面上有技能、模型读不到。
      for (const skill of contrib.skills ?? []) {
        expect(fs.existsSync(path.join(dest!, skill.path)), `missing skill path ${skill.path}`).toBe(true);
      }
      // workbench 的 entry 是面板脚本，缺了就是空白面板。
      for (const panel of contrib.workbench ?? []) {
        if (panel.entry === undefined) continue;
        expect(fs.existsSync(path.join(dest!, panel.entry)), `missing workbench entry ${panel.entry}`).toBe(true);
      }
      // apps 的命令：只有写死 ${plugin} 相对路径的能在安装期断言，${node}/${env:} 由宿主展开。
      for (const app of contrib.apps ?? []) {
        const command = expand(app.command, dest!);
        if (command.includes("${") || !path.isAbsolute(command)) continue;
        expect(fs.existsSync(command), `missing app command ${command}`).toBe(true);
      }
      // 没有任何贡献的包（素材包）至少得带点东西，空目录等于装了个寂寞。
      if (Object.keys(contrib).length === 0) {
        expect(dirSize(dest!)).toBeGreaterThan(0);
      }
    });
  }
});
