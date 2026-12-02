import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_PLUGINHUB_CATALOG_URL,
  listPluginHubSources,
  normalizeCatalog,
  pluginHubCatalogCachePathFor,
  PluginHub,
  resolveBundledCatalogFile,
  resolveDefaultCatalogUrl,
  writePluginHubSources,
} from "../src/main/plugin-hub";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const catalogPath = path.join(repoRoot, "packs", "pluginhub", "index.json");

describe("listPluginHubSources", () => {
  const prevRepo = process.env.LAJI_DEV_REPO;
  const prevUrl = process.env.NERVE_PLUGINHUB_CATALOG_URL;
  const prevConfig = process.env.LAJI_CONFIG_DIR;

  afterEach(() => {
    if (prevRepo === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prevRepo;
    if (prevUrl === undefined) delete process.env.NERVE_PLUGINHUB_CATALOG_URL;
    else process.env.NERVE_PLUGINHUB_CATALOG_URL = prevUrl;
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
  });

  it("appends the official source as fallback and dedupes by URL", () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-src-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    expect(resolveDefaultCatalogUrl(opts)).toBe(pathToFileURL(catalogPath).href);

    // No sources.json yet (first run): the default markets are seeded, and the
    // official source always closes the list as the builtin fallback.
    const seeded = listPluginHubSources(opts);
    expect(seeded.map((s) => s.name)).toEqual(["DSH 插件市场", "AstrBot 插件集合", "PluginHub"]);
    expect(seeded.at(-1)?.builtin).toBe(true);
    expect(seeded.every((s) => s.enabled)).toBe(true);

    // A saved row pointing at the official URL is dropped (would double-load).
    writePluginHubSources([
      { name: "官方镜像", url: pathToFileURL(catalogPath).href, enabled: true },
      { name: "团队源", url: "file:///tmp/team/index.json", enabled: true },
    ]);
    const sources = listPluginHubSources(opts);
    expect(sources.map((s) => s.name)).toEqual(["团队源", "PluginHub"]);
    expect(sources[1]?.builtin).toBe(true);
  });

  it("seeds no third-party market in a packaged install", () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-clean-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    // The installer ships this file too, so point resources at the repo copy and
    // confirm the bundled lookup still finds it.
    const proc = process as { resourcesPath?: string };
    const prevResources = proc.resourcesPath;
    proc.resourcesPath = repoRoot;
    try {
      const opts = { appRoot: path.join(repoRoot, "apps", "laji-agent"), packaged: true };
      // 安装包里只有 Laji 官方源：DSH / AstrBot 是 dev 才播种的第三方市场。
      const sources = listPluginHubSources(opts);
      expect(sources.map((s) => s.name)).toEqual(["PluginHub"]);
      expect(sources[0]?.builtin).toBe(true);
    } finally {
      if (prevResources === undefined) delete proc.resourcesPath;
      else proc.resourcesPath = prevResources;
    }
  });

  it("keeps a packaged install on the remote catalog, not the shipped snapshot", () => {
    process.env.LAJI_CONFIG_DIR = path.join(os.tmpdir(), `nerve-pluginhub-pkg-${Date.now()}`);
    delete process.env.LAJI_DEV_REPO;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    const proc = process as { resourcesPath?: string };
    const prevResources = proc.resourcesPath;
    proc.resourcesPath = repoRoot;
    try {
      const opts = { appRoot: path.join(repoRoot, "apps", "laji-agent"), packaged: true };
      // The snapshot is there, and still not the source: it is frozen at build
      // time, so preferring it pinned installed clients to the plugin versions
      // inside that one installer.
      expect(fs.existsSync(resolveBundledCatalogFile(opts) ?? "")).toBe(true);
      expect(resolveDefaultCatalogUrl(opts)).toBe(DEFAULT_PLUGINHUB_CATALOG_URL);
    } finally {
      if (prevResources === undefined) delete proc.resourcesPath;
      else proc.resourcesPath = prevResources;
    }
  });

  it("loadCatalog falls back to the shipped snapshot when the remote is unreachable", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-offline-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    delete process.env.LAJI_DEV_REPO;

    const resources = path.join(tmpConfig, "resources");
    fs.mkdirSync(path.join(resources, "packs", "pluginhub"), { recursive: true });
    fs.writeFileSync(
      path.join(resources, "packs", "pluginhub", "index.json"),
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "offline.only",
            name: "Offline Only",
            description: "shipped with the installer",
            category: "tool",
            version: "1.0.0",
            install: { type: "bundled" },
          },
        ],
      }),
      "utf8",
    );
    // Nothing listens on port 1, so the fetch fails fast and no cache exists yet.
    process.env.NERVE_PLUGINHUB_CATALOG_URL = "http://127.0.0.1:1/index.json";

    const proc = process as { resourcesPath?: string };
    const prevResources = proc.resourcesPath;
    proc.resourcesPath = resources;
    try {
      const opts = { appRoot: path.join(repoRoot, "apps", "laji-agent"), packaged: true };
      const hub = new PluginHub(opts);
      const { entries, status } = await hub.loadCatalog(true);

      expect(status.sources?.find((s) => s.name === "PluginHub")?.error).toBeTruthy();
      expect(entries.some((e) => e.id === "offline.only")).toBe(true);
    } finally {
      if (prevResources === undefined) delete proc.resourcesPath;
      else proc.resourcesPath = prevResources;
    }
  });

  it("honours the catalog's pinned order ahead of featured-then-name", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-order-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    // The shipped catalog carries the pinned order; the official source is the
    // only market here, so the list is exactly what the file declares.
    writePluginHubSources([{ name: "官方源", url: pathToFileURL(catalogPath).href, enabled: true }]);

    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    const hub = new PluginHub(opts);
    const { entries } = await hub.loadCatalog(true);

    expect(entries.slice(0, 8).map((e) => e.id)).toEqual([
      "com.nerve.laji-pet",
      "com.nerve.aha-pet",
      "com.nerve.pet-char-catgirl",
      "com.nerve.pet-char-claude",
      "com.nerve.pet-char-gpt",
      "com.nerve.pet-char-extra",
      "com.nerve.laji-pet-hands",
      "com.nerve.dsh-intro-video",
    ]);
  });

  it("loadCatalog tags entries with their source; first source wins id conflicts", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-hub-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    const teamRoot = path.join(tmpConfig, "team");
    fs.mkdirSync(teamRoot, { recursive: true });
    const bundled = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
      plugins: { id: string; version: string; description: string; install: unknown }[];
    };
    const firstId = bundled.plugins[0]!.id;
    const overridden = structuredClone(bundled);
    const row = overridden.plugins.find((p) => p.id === firstId)!;
    row.version = "9.9.9";
    row.description = "team mirror overrides official";
    row.install = { type: "bundled" };
    // Team source only declares one id; the rest fall through to the official source.
    overridden.plugins = [row];
    fs.writeFileSync(path.join(teamRoot, "index.json"), JSON.stringify(overridden), "utf8");

    writePluginHubSources([{ name: "团队源", url: pathToFileURL(path.join(teamRoot, "index.json")).href, enabled: true }]);

    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    const hub = new PluginHub(opts);
    const { entries, status } = await hub.loadCatalog(true);

    expect(status.ok).toBe(true);
    expect(status.sources?.map((s) => s.name)).toEqual(["团队源", "PluginHub"]);
    // First source wins the id conflict and keeps its metadata. (Bundled packs
    // report their local manifest version — catalog row only overrides text.)
    expect(entries.find((e) => e.id === firstId)?.source).toBe("团队源");
    expect(entries.find((e) => e.id === firstId)?.description).toBe("team mirror overrides official");
    // Rows only in the official catalog keep the official source tag.
    expect(entries.some((e) => e.source === "PluginHub" && e.id !== firstId)).toBe(true);
    // Per-URL cache files are written for offline fallback.
    expect(fs.existsSync(pluginHubCatalogCachePathFor(pathToFileURL(catalogPath).href))).toBe(true);
  });

  it("marks a row installable only when its index points at a fetchable repo", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-installable-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    fs.mkdirSync(tmpConfig, { recursive: true });
    const index = path.join(tmpConfig, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.ext-gh",
            name: "Ext GitHub",
            description: "",
            category: "dev",
            version: "1.0.0",
            install: { type: "github", owner: "o", repo: "r", ref: "deadbee" },
          },
          { id: "team.no-source", name: "No Source", description: "", category: "dev", version: "1.0.0" },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    const hub = new PluginHub(opts);
    const { entries } = await hub.loadCatalog(true);

    expect(entries.find((e) => e.id === "team.ext-gh")?.installable).toBe(true);
    expect(hub.remoteGithubPlan("team.ext-gh")).toEqual({ owner: "o", repo: "r", ref: "deadbee" });
    // No plan → the install path must not try to download anything.
    expect(entries.find((e) => e.id === "team.no-source")?.installable).toBe(false);
    expect(hub.remoteGithubPlan("team.no-source")).toBeNull();
  });

  it("falls back to the official source when a custom source fails to load", async () => {    const tmpConfig = path.join(os.tmpdir(), `nerve-pluginhub-err-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_PLUGINHUB_CATALOG_URL;

    writePluginHubSources([{ name: "坏源", url: "file:///nonexistent/path/index.json", enabled: true }]);

    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    const hub = new PluginHub(opts);
    const { entries, status } = await hub.loadCatalog(true);

    const bad = status.sources?.find((s) => s.name === "坏源");
    expect(bad?.ok).toBe(false);
    expect(bad?.error).toBeTruthy();
    // The official source still loads; the market is not empty.
    expect(status.ok).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.source !== "坏源")).toBe(true);
  });
});

describe("normalizeCatalog", () => {
  it("passes a native Laji catalog through untouched", () => {
    const native = {
      version: 1,
      updated_at: "2026-10-30",
      plugins: [{ id: "com.nerve.x", name: "X", description: "", category: "tool", version: "1.0.0", install: { type: "bundled" } }],
    };
    expect(normalizeCatalog(native)).toEqual(native);
  });

  it("adapts the DSH market (localised text, newest version, git source)", () => {
    const doc = normalizeCatalog({
      format: 1,
      plugins: [
        {
          name: "dsh-our-free-model",
          title: { en: "@Ebony-Vinyl/dsh-our-free-model" },
          description: { en: "Free model router", zh: "免费模型路由" },
          author: "Ebony-Vinyl",
          repository: { url: "https://github.com/ebony/dsh-free-model" },
          metadata: { category: "agents", keywords: ["llm", "  ", "router"], sortKeys: { stars: 50642 } },
          versions: [
            { version: "2.6.0", publishTimestamp: 100, source: { type: "npm" } },
            {
              version: "2.7.2",
              publishTimestamp: 200,
              source: { type: "git", url: "https://github.com/ebony/dsh-free-model", commit: "abc123" },
            },
          ],
        },
        // npm entries get a registry install plan too (3844 rows publish there and
        // nowhere else) — that is what makes UI plugins reachable at all.
        { name: "@scope/npm-only", versions: [{ version: "1.0.0", publishTimestamp: 1, source: { type: "npm" } }] },
        // A title that is a real name still wins over the id.
        {
          name: "dsh-whale-widget",
          title: { zh: "小鲸鱼挂件" },
          versions: [{ version: "0.5.0", publishTimestamp: 1, source: { type: "npm" } }],
        },
      ],
    });

    expect(doc.plugins).toHaveLength(3);
    const first = doc.plugins[0]!;
    expect(first.id).toBe("hub.dsh-our-free-model");
    // The title is the repo slug, not a name — the id is shown instead.
    expect(first.name).toBe("dsh-our-free-model");
    expect(first.description).toBe("免费模型路由");
    expect(first.version).toBe("2.7.2");
    expect(first.category).toBe("agents");
    // Source-native tags and stars ride along; blank entries are dropped.
    expect(first.keywords).toEqual(["llm", "router"]);
    expect(first.stars).toBe(50642);
    expect(first.publisher).toBe("Ebony-Vinyl");
    expect(first.homepage).toBe("https://github.com/ebony/dsh-free-model");
    expect(first.install).toEqual({ type: "github", owner: "ebony", repo: "dsh-free-model", ref: "abc123" });

    const second = doc.plugins[1]!;
    // Scoped id, no title: the @scope is dropped for display, id keeps it.
    expect(second.name).toBe("npm-only");
    // `@scope/` is not a legal plugin id: external rows live under `hub.`.
    expect(second.id).toBe("hub.scope-npm-only");
    // The scope is kept for the registry URL; only the *file* name drops it.
    expect(second.install).toEqual({ type: "npm", name: "@scope/npm-only", version: "1.0.0" });

    expect(doc.plugins[2]?.name).toBe("小鲸鱼挂件");
  });

  it("keeps a release install spec from the official catalog", () => {
    // 桌宠那类自带宿主程序的包：本体是 Release 资产，仓库里只有源码，
    // 所以只能靠 tag + asset 装，仓库转化路径永远装不出可运行的形态。
    const doc = normalizeCatalog({
      version: 1,
      plugins: [
        {
          id: "com.nerve.laji-pet",
          name: "大肥鱼桌宠（DSH）",
          description: "desktop pet",
          category: "desktop",
          version: "1.1.0",
          install: {
            type: "release",
            owner: "13140983173",
            repo: "laji",
            tag: "dsh-pet-v1.1.0",
            asset: "dsh-pet-1.1.0-win-x64.zip",
            sha256: "AB",
          },
        },
      ],
    });

    expect(doc.plugins[0]?.install).toEqual({
      type: "release",
      owner: "13140983173",
      repo: "laji",
      tag: "dsh-pet-v1.1.0",
      asset: "dsh-pet-1.1.0-win-x64.zip",
      sha256: "AB",
    });
  });

  it("adapts the AstrBot collection (id-keyed map)", () => {
    const doc = normalizeCatalog({
      "astrbot-plugin-meihua": {
        display_name: "梅花易数",
        desc: "梅花易数起卦断卦工具",
        author: "g985892345",
        repo: "https://github.com/985892345/astrbot_plugin_meihua",
        tags: ["玄学", "占卜"],
      },
      // Repo off GitHub + no display name: still listed, just not installable.
      // `tags` may arrive as a comma string — three rows in the collection do.
      "astrbot-plugin-bare": { desc: "bare entry", author: "someone", repo: "https://gitlab.com/x/y", tags: "a, b" },
    });

    expect(doc.plugins.map((p) => p.id)).toEqual(["hub.astrbot-plugin-meihua", "hub.astrbot-plugin-bare"]);
    expect(doc.plugins[0]?.name).toBe("梅花易数");
    expect(doc.plugins[0]?.keywords).toEqual(["玄学", "占卜"]);
    expect(doc.plugins[0]?.install).toEqual({ type: "github", owner: "985892345", repo: "astrbot_plugin_meihua" });
    // AstrBot rows are installable now: the Python bridge (astrbot-bridge.py)
    // runs them, and the install-time probe is the gate — no botRuntime veto.
    expect(doc.plugins[0]?.botRuntime).toBeUndefined();
    expect(doc.plugins[1]?.name).toBe("astrbot-plugin-bare");
    expect(doc.plugins[1]?.keywords).toEqual(["a", "b"]);
    expect(doc.plugins[1]?.install).toBeUndefined();
  });

  it("rejects payloads it cannot recognise", () => {
    expect(() => normalizeCatalog({ hello: 1 })).toThrow();
    expect(() => normalizeCatalog("nope")).toThrow();
  });
});
