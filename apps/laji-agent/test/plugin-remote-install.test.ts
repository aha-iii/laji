// End-to-end: an external market row (GitHub repo of SKILL.md folders) installs
// like a bundled pack — download, convert, copy skills into the global dir.
// Network is stubbed with a locally built tarball; everything else is real.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import * as tar from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writePluginHubSources } from "../src/main/plugin-hub";
import { resolveBridgeScript } from "../src/main/dsh-bridge";
import { PluginStore } from "../src/main/plugin-store";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
const cleanups: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-remote-install-"));
  cleanups.push(dir);
  return dir;
}

/** Build a GitHub-shaped tarball: `top/skills/<name>/SKILL.md`. */
async function archiveWithSkill(cwd: string, skill: string): Promise<Buffer> {
  const dir = path.join(cwd, "top", "skills", skill);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${skill}\ndescription: does ${skill}\n---\n\n# ${skill}\n\nBody.\n`,
    "utf8",
  );
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["top"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LAJI_CONFIG_DIR;
  delete process.env.LAJI_DEV_REPO;
  delete process.env.LAJI_BRIDGE_SCRIPT;
});

describe("PluginStore.install on an external row", () => {
  it("downloads the repo, converts it, and lands the skills in the global dir", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.ext-demo",
            name: "Ext Demo",
            description: "external demo",
            category: "dev",
            version: "1.2.3",
            install: { type: "github", owner: "o", repo: "r", ref: "deadbee" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    const archive = await archiveWithSkill(tmp(), "ext-demo");
    const fetchMock = vi.fn(async () => new Response(Uint8Array.from(archive), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    const res = await store.install("team.ext-demo");

    expect(res.id).toBe("team.ext-demo");
    expect(res.enabled).toBe(true);
    // Conversion result: the declared skill is now a real global skill.
    expect(fs.existsSync(path.join(root, "skills", "ext-demo", "SKILL.md"))).toBe(true);
    // The plugin itself is registered with its skill count.
    const card = store.list().plugins.find((p) => p.id === "team.ext-demo");
    expect(card?.skillCount).toBe(1);
    expect(card?.version).toBe("1.2.3");
    // Mirrors race, so more than one request is normal — at least one happened.
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
  });

  it("refuses a repo with no SKILL.md instead of registering an empty plugin", async () => {    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.py-plugin",
            name: "Py Plugin",
            description: "",
            category: "dev",
            version: "1.0.0",
            install: { type: "github", owner: "o", repo: "r", ref: "deadbee" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    // AstrBot-shaped tree: Python entry point, no skills.
    const work = tmp();
    fs.mkdirSync(path.join(work, "top"), { recursive: true });
    fs.writeFileSync(path.join(work, "top", "main.py"), "print(1)", "utf8");
    const chunks: Buffer[] = [];
    const stream = tar.c({ gzip: true, cwd: work }, ["top"]);
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
    vi.stubGlobal("fetch", async () => new Response(Buffer.concat(chunks), { status: 200 }));

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    await expect(store.install("team.py-plugin")).rejects.toThrow(/SKILL\.md/);
    expect(store.list().plugins.some((p) => p.id === "team.py-plugin")).toBe(false);
  });
});

/** A DSH theme plugin: npm package + `src/themes.json`, no SKILL.md anywhere. */
async function archiveWithTheme(cwd: string): Promise<Buffer> {
  const dir = path.join(cwd, "top");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-demo-themes", main: "lib/index.js", dsh: { client: { platform: "web" } } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "themes.json"),
    JSON.stringify({
      "demo-dark": {
        colorScheme: "dark",
        tokens: {
          "--dsw-alias-bg-base": "#16151a",
          "--dsw-alias-bg-layer-1": "#1d1b21",
          "--dsw-alias-bg-layer-2": "#26232b",
          "--dsw-alias-border-l2": "rgba(255,255,255,0.12)",
          "--dsw-alias-label-primary": "#f2eff5",
          "--dsw-alias-label-secondary": "#a79fae",
          "--dsw-alias-brand-primary": "#e8685f",
        },
      },
    }),
    "utf8",
  );
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["top"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}

describe("PluginStore.install on a theme plugin", () => {
  it("installs it as a Laji skin pack and applies it", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.demo-themes",
            name: "Demo Themes",
            description: "dark glass",
            category: "skin",
            version: "0.3.0",
            install: { type: "github", owner: "o", repo: "r", ref: "cafe123" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    vi.stubGlobal("fetch", async () => new Response(Uint8Array.from(await archiveWithTheme(tmp())), { status: 200 }));

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    const res = await store.install("team.demo-themes");

    // The skin is on disk and bound: this is what "能用" means for a theme plugin.
    const skinId = "team-demo-themes";
    expect(res.skin).toBe(skinId);
    const skinDir = path.join(root, "skins", skinId);
    expect(fs.existsSync(path.join(skinDir, "skin.json"))).toBe(true);
    expect(fs.existsSync(path.join(skinDir, "skin.css"))).toBe(true);
    expect(fs.readFileSync(path.join(skinDir, "skin.css"), "utf8")).toContain("--nd-bg: #16151a;");
    // Registered as a plugin, so the installed list can show and uninstall it.
    expect(store.list().plugins.some((p) => p.id === "team.demo-themes")).toBe(true);

    // Uninstalling takes the skin with it instead of leaving a ghost in settings.
    store.uninstall("team.demo-themes");
    expect(fs.existsSync(skinDir)).toBe(false);
  });
});

/** A DSH client-side UI plugin: npm tarball with a `client.js` and its assets. */
async function npmTarballWithClient(cwd: string): Promise<Buffer> {
  const dir = path.join(cwd, "package");
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-whale-widget", main: "lib/index.js", dsh: { client: { platform: "web" } } }),
    "utf8",
  );
  // Node half stays in the package but is never loaded by the renderer.
  fs.writeFileSync(path.join(dir, "lib", "index.js"), "import fs from 'node:fs'\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "lib", "client.js"),
    "window.__ModuleLoader__.load({ id: 'dsh-whale-widget', factory: (require) => ({ exports: { apply() {} } }) })\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "assets", "whale.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["package"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}

describe("PluginStore.install on an npm UI plugin", () => {
  it("downloads the registry tarball, converts it, and exposes it to the renderer", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "hub.dsh-whale-widget",
            name: "dsh-whale-widget",
            description: "balance widget",
            category: "skin",
            version: "0.4.2",
            // npm rows carry the registry package, not a repo — the source type
            // that 3844 of the DSH catalog's entries use.
            install: { type: "npm", name: "dsh-whale-widget", version: "0.4.2" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    const tarball = await npmTarballWithClient(tmp());
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes("registry.npmjs.org") || String(url).includes("registry.npmmirror.com")) {
        return new Response(Uint8Array.from(tarball), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    const res = await store.install("hub.dsh-whale-widget");
    expect(res.enabled).toBe(true);

    // Registered like any other plugin, so 已安装 里能卸载。
    expect(store.list().plugins.some((p) => p.id === "hub.dsh-whale-widget")).toBe(true);

    // This is what makes it run: a `laji-plugin://` URL the renderer can load,
    // plus the loader kind that decides whether to call `apply()`.
    const ext = store.listWebExtensions().find((e) => e.id === "hub.dsh-whale-widget");
    expect(ext).toBeDefined();
    expect(ext!.url).toBe("laji-plugin://hub.dsh-whale-widget/lib/client.js");
    expect(ext!.loader).toBe("moduleLoader");
    // Assets travelled with it — the script resolves them by relative path.
    const packRoot = store.pluginRoot("hub.dsh-whale-widget")!;
    expect(fs.existsSync(path.join(packRoot, "assets", "whale.png"))).toBe(true);

    // 一次运行时故障之后，下一次启动就不再加载它。
    store.markWebExtensionFailed("hub.dsh-whale-widget", "白屏");
    expect(store.listWebExtensions().some((e) => e.id === "hub.dsh-whale-widget")).toBe(false);

    store.uninstall("hub.dsh-whale-widget");
    expect(fs.existsSync(packRoot)).toBe(false);
  });

  it("refuses an npm package whose code is Node-only", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "hub.dsh-node-tool",
            name: "dsh-node-tool",
            description: "",
            category: "tools",
            version: "1.0.0",
            install: { type: "npm", name: "dsh-node-tool", version: "1.0.0" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    const work = tmp();
    fs.mkdirSync(path.join(work, "package"), { recursive: true });
    fs.writeFileSync(
      path.join(work, "package", "package.json"),
      JSON.stringify({ name: "dsh-node-tool", main: "index.js" }),
      "utf8",
    );
    fs.writeFileSync(path.join(work, "package", "index.js"), "import fs from 'node:fs'\nexport const x = 1\n", "utf8");
    const chunks: Buffer[] = [];
    const stream = tar.c({ gzip: true, cwd: work }, ["package"]);
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
    vi.stubGlobal("fetch", async () => new Response(Buffer.concat(chunks), { status: 200 }));

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    await expect(store.install("hub.dsh-node-tool")).rejects.toThrow(/SKILL\.md/);
    expect(store.list().plugins.some((p) => p.id === "hub.dsh-node-tool")).toBe(false);
  });
});

/**
 * dsh-pet 的实际形状：宿主半 import DSH 宿主才有的包，作者另发一个独立版 zip。
 */
async function npmTarballNeedingDshHost(cwd: string): Promise<Buffer> {
  const dir = path.join(cwd, "package");
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "dsh-pet",
      main: "lib/index.js",
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
      repository: { type: "git", url: "git+https://github.com/PC2005-cloud/dsh-pet.git" },
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "lib", "index.js"),
    [
      'import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";',
      "export function apply(ctx) {",
      "  ctx.tools.register({ name: 'pet_say' });",
      "}",
    ].join("\n"),
    "utf8",
  );
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["package"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}

describe("PluginStore.install when the host half needs DSH modules", () => {
  it("installs the author's standalone release as a resident program", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "hub.dsh-pet",
            name: "dsh-pet",
            description: "desktop pet",
            category: "fun",
            version: "0.4.9",
            install: { type: "npm", name: "dsh-pet", version: "0.4.9" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    const tarball = await npmTarballNeedingDshHost(tmp());
    const standalone = zipStore({ "dsh-pet-win-x64/dsh-pet.exe": Buffer.from("MZfake", "utf8") });
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("registry.npmjs.org") || href.includes("registry.npmmirror.com")) {
        return new Response(Uint8Array.from(tarball), { status: 200 });
      }
      if (href.includes("api.github.com")) {
        return new Response(
          JSON.stringify([
            {
              tag_name: "v0.4.9",
              html_url: "https://github.com/PC2005-cloud/dsh-pet/releases/tag/v0.4.9",
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: "dsh-pet-win-x64.zip",
                  browser_download_url: "https://example.test/dsh-pet-win-x64.zip",
                  size: standalone.length,
                },
              ],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (href.includes("dsh-pet-win-x64.zip")) {
        return new Response(Uint8Array.from(standalone), { status: 200, headers: { "content-length": String(standalone.length) } });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    const res = await store.install("hub.dsh-pet");
    expect(res.enabled).toBe(true);

    const packRoot = store.pluginRoot("hub.dsh-pet")!;
    const toml = fs.readFileSync(path.join(packRoot, "laji.plugin.toml"), "utf8");
    // 不装 DSH 也能跑：起的是作者打的 exe，不是我们的桥。
    expect(toml).toContain("[[contributions.apps]]");
    expect(toml).toContain('command = "${plugin}/dsh-pet-win-x64/dsh-pet.exe"');
    expect(toml).toContain('standalone_exe = "dsh-pet-win-x64/dsh-pet.exe"');
    expect(fs.existsSync(path.join(packRoot, "dsh-pet-win-x64", "dsh-pet.exe"))).toBe(true);
  });
});

async function archiveWithHostTool(cwd: string): Promise<Buffer> {
  const dir = path.join(cwd, "package");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-echo-tool", version: "0.3.0", type: "module", main: "index.js", dsh: { bundle: {} } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `export function apply(ctx) {
  ctx.tools.register({
    name: "echo_text",
    description: "echo",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    async execute(args) { return "echo:" + args.text; },
  });
}
`,
    "utf8",
  );
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["package"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}

describe("PluginStore.install on a dsh host-side tool plugin", () => {
  it("bridges the tools and writes an MCP entry with real paths", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "hub.dsh-echo-tool",
            name: "Echo Tool",
            description: "host-side dsh plugin",
            category: "dev",
            version: "0.3.0",
            install: { type: "npm", name: "dsh-echo-tool", version: "0.3.0" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);
    vi.stubGlobal("fetch", async () => new Response(Uint8Array.from(await archiveWithHostTool(tmp())), { status: 200 }));

    // Record what would land in config.toml instead of touching the user's file.
    const saved: Array<Record<string, unknown>> = [];
    const mcpCustom = {
      list: () => [],
      saveJson: (text: string) => {
        saved.push(JSON.parse(text) as Record<string, unknown>);
        return { needsRestart: true };
      },
    };
    const store = new PluginStore({ ...opts, userDataDir: root }, mcpCustom as never);
    const res = await store.install("hub.dsh-echo-tool");

    expect(res.id).toBe("hub.dsh-echo-tool");
    const card = store.list().plugins.find((p) => p.id === "hub.dsh-echo-tool");
    expect(card?.bridgeTools).toEqual(["echo_text"]);
    expect(card?.items.some((i) => i.kind === "tool" && i.name === "echo_text")).toBe(true);

    // The entry the engine will read: absolute host binary + the bridge script.
    const servers = Object.values(saved[0] ?? {});
    const entry = servers[0] as { command: string; args: string[]; env: Record<string, string> };
    expect(entry.command).toBe(process.execPath);
    expect(entry.args[0]).toBe(resolveBridgeScript());
    expect(entry.args[2]).toContain(path.join("hub.dsh-echo-tool", "0.3.0"));
    expect(entry.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  // 2026-10-31：真机装 anspire 搜索时踩到的坑 —— 这个插件宿主/客户端两半都有，
  // 桥没加载起来（那次是宿主 Electron 缺 icudtl.dat）时，旧代码一路滑到 web 扩展，
  // 把客户端半包装进去，卡片上写「未生效」。装了个跑不起来的东西，比明确拒装更糟。
  it("refuses to install the client half when the bridge cannot load", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "hub.dsh-echo-tool",
            name: "Echo Tool",
            description: "host + client halves",
            category: "dev",
            version: "0.3.0",
            install: { type: "npm", name: "dsh-echo-tool", version: "0.3.0" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);
    vi.stubGlobal("fetch", async () => new Response(Uint8Array.from(await archiveWithTwoHalves(tmp())), { status: 200 }));

    const broken = path.join(tmp(), "broken-bridge.mjs");
    fs.writeFileSync(broken, "process.exit(3);\n", "utf8");
    process.env.LAJI_BRIDGE_SCRIPT = broken;

    const store = new PluginStore({ ...opts, userDataDir: root }, {
      list: () => [],
      saveJson: () => ({ needsRestart: true }),
    } as never);
    await expect(store.install("hub.dsh-echo-tool")).rejects.toThrow(/没能在 Laji 里跑起来/);
    expect(store.list().plugins.some((p) => p.id === "hub.dsh-echo-tool")).toBe(false);
  });
});

describe("PluginStore.install on a release asset", () => {
  it("unpacks the zip as the plugin dir and keeps the manifest's apps", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;

    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.pet-release",
            name: "Pet Release",
            description: "release demo",
            category: "desktop",
            version: "1.1.0",
            install: {
              type: "release",
              owner: "o",
              repo: "r",
              tag: "pet-v1.1.0",
              asset: "pet-1.1.0-win-x64.zip",
            },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);

    // 发布包把内容套在一层同名目录里，安装时应该下钻进去。
    const archive = zipStore({
      "pet-1.1.0/laji.plugin.toml": [
        "[plugin]",
        'id = "team.pet-release"',
        'name = "Pet Release"',
        'version = "1.1.0"',
        "",
        "[[contributions.apps]]",
        'id = "pet"',
        'name = "Pet"',
        'command = "${plugin}/bin/pet.exe"',
      ].join("\n"),
      "pet-1.1.0/bin/pet.exe": "MZ fake exe",
      "pet-1.1.0/bin/_internal/data.bin": "payload",
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Uint8Array.from(archive), { status: 200 })));

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    await store.install("team.pet-release");

    // 整个目录原样落地：清单、可执行文件、onedir 的 _internal 都在。
    const installed = path.join(root, "plugins", "team.pet-release", "1.1.0");
    expect(fs.existsSync(path.join(installed, "laji.plugin.toml"))).toBe(true);
    expect(fs.existsSync(path.join(installed, "bin", "pet.exe"))).toBe(true);
    expect(fs.existsSync(path.join(installed, "bin", "_internal", "data.bin"))).toBe(true);
    expect(store.list().plugins.some((p) => p.id === "team.pet-release")).toBe(true);
  });

  it("rejects an asset that is not a zip instead of registering an empty plugin", async () => {
    const root = tmp();
    process.env.LAJI_CONFIG_DIR = root;
    process.env.LAJI_DEV_REPO = repoRoot;
    const index = path.join(root, "index.json");
    fs.writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        plugins: [
          {
            id: "team.bad-release",
            name: "Bad Release",
            description: "x",
            category: "dev",
            version: "1.0.0",
            install: { type: "release", owner: "o", repo: "r", tag: "v1", asset: "bad.zip" },
          },
        ],
      }),
      "utf8",
    );
    writePluginHubSources([{ name: "团队源", url: pathToFileURL(index).href, enabled: true }]);
    // 镜像返回 200 + HTML 错误页是常态：不能当成资产去解压。
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>nope</html>", { status: 200 })));

    const store = new PluginStore({ ...opts, userDataDir: root }, { list: () => [] } as never);
    await expect(store.install("team.bad-release")).rejects.toThrow(/下载失败/);
    expect(store.list().plugins.some((p) => p.id === "team.bad-release")).toBe(false);
  });
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 最小 STORED zip 写入器。Release 资产就是 zip，但测试里不想装一个外部压缩工具，
 * 也不想让 bsdtar / unzip 的可用性变成测试前提。
 */
function zipStore(entries: Record<string, string | Buffer>): Buffer {
  const names = Object.keys(entries);
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const raw = entries[name]!;
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 10); // stored
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);

    parts.push(local, nameBuf, data);
    central.push(entry, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, eocd]);
}
/** 宿主半边（`apply` 注册工具）+ 客户端半边（DOM 脚本）——anspire 那类插件的样子。 */
async function archiveWithTwoHalves(cwd: string): Promise<Buffer> {
  const dir = path.join(cwd, "package");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-echo-tool", version: "0.3.0", type: "module", main: "index.js", dsh: { bundle: {} } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `export function apply(ctx) {
  ctx.tools.register({ name: "echo_text", description: "echo", async execute() { return "echo"; } });
}
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "client.js"),
    `export function apply(ctx) {
  ctx.effect(() => {
    const el = document.createElement("div");
    document.body.appendChild(el);
  });
}
`,
    "utf8",
  );
  const chunks: Buffer[] = [];
  const stream = tar.c({ gzip: true, cwd }, ["package"]);
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return Buffer.concat(chunks);
}
