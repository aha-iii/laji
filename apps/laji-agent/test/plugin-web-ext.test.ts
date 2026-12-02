// Web 扩展转换：把 DSH 的客户端插件包认出来，并摆成 Laji 能装的形状。
//
// 这里测的都是**判定**而不是 Electron 行为：真跑起来由渲染层负责，但「这个包能不能
// 装、入口在哪、要用哪种加载器」决定了一个条目显示为可装还是灰态，判错就会出现
// 「按钮能点但什么都没有」或者「明明能装却灰着」。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { buildWebExtensionPack, findClientEntry, readWebExtension } from "../src/main/plugin-web-ext";
import { parsePluginManifest } from "../src/shared/plugin-manifest";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "laji-webext-"));
}

function write(root: string, rel: string, body: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf8");
}

const meta = { id: "hub.dsh-demo", name: "Demo", version: "1.2.3", description: "演示插件" };

describe("findClientEntry", () => {
  it("finds the official DSH client entry and marks it moduleLoader", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.js", dsh: { client: { platform: "web" } } }));
    write(root, "lib/index.js", "import fs from 'node:fs'\nexport default function () {}\n");
    write(
      root,
      "lib/client.js",
      'window.__ModuleLoader__.load({ id: "demo", factory: (require) => { const react = require("react"); return { exports: {} } } })',
    );

    expect(findClientEntry(root)).toEqual({ entry: "lib/client.js", loader: "moduleLoader" });
  });

  it("treats a self-executing DOM script as classic (the whale widget shape)", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.js" }));
    write(root, "lib/index.js", "import path from 'node:path'\n");
    write(root, "assets/whale-widget.js", "(function () {\n  document.body.appendChild(document.createElement('div'))\n})()\n");

    expect(findClientEntry(root)).toEqual({ entry: "assets/whale-widget.js", loader: "classic" });
  });

  it("ignores a Node-side entry even when it mentions the DOM", () => {
    const root = tmp();
    // `main` is the Node plugin and it also happens to call document.* — copying it
    // into the renderer would throw on its first `import fs` line.
    write(root, "package.json", JSON.stringify({ main: "index.js" }));
    write(root, "index.js", "import fs from 'node:fs'\nconst x = document.createElement('div')\n");

    expect(findClientEntry(root)).toBeNull();
  });

  it("returns null for a package with no browser code at all", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.mjs" }));
    write(root, "lib/index.mjs", "import fs from 'node:fs'\nexport function apply() {}\n");

    expect(findClientEntry(root)).toBeNull();
  });

  it("honours exports[\"./client\"] over the location conventions", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "index.js", exports: { "./client": "./ui/boot.js" } }));
    write(root, "index.js", "import x from 'node:os'\n");
    write(root, "ui/boot.js", "window.__ModuleLoader__.load({ id: 'x', factory: () => ({}) })");

    expect(findClientEntry(root)).toEqual({ entry: "ui/boot.js", loader: "moduleLoader" });
  });

  it("finds the contract when the bundle only mentions it past the 8KB head", () => {
    const root = tmp();
    // dsh-pet 的 `lib/client.js` 有 682KB，`window.__ModuleLoader__.load(...)` 在末尾。
    // 只看头部就会判成「不是浏览器代码」，包明明带契约却装不上。
    write(root, "package.json", JSON.stringify({ main: "lib/index.js", dsh: { client: { inject: [], platform: "web" } } }));
    write(root, "lib/index.js", "import fs from 'node:fs'\nexport function apply() {}\n");
    write(
      root,
      "lib/client.js",
      `;(()=>{${'const PAD = 0;\n'.repeat(900)}window.__ModuleLoader__.load({ id: "big", factory: () => ({}) });`,
    );

    expect(findClientEntry(root)).toEqual({ entry: "lib/client.js", loader: "moduleLoader" });
  });

  it("honours a path declared in dsh.client.entry", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.js", dsh: { client: { entry: "./ui/main.js" } } }));
    write(root, "lib/index.js", "import fs from 'node:fs'\n");
    write(root, "ui/main.js", "window.__ModuleLoader__.load({ id: 'x', factory: () => ({}) })");

    expect(findClientEntry(root)).toEqual({ entry: "ui/main.js", loader: "moduleLoader" });
  });

  it("honours exports[\"./client\"] written as an object", () => {
    const root = tmp();
    write(
      root,
      "package.json",
      JSON.stringify({ main: "index.js", exports: { "./client": { types: "./ui/boot.d.ts", default: "./ui/boot.js" } } }),
    );
    write(root, "index.js", "import x from 'node:os'\n");
    write(root, "ui/boot.js", "window.__ModuleLoader__.load({ id: 'x', factory: () => ({}) })");

    expect(findClientEntry(root)).toEqual({ entry: "ui/boot.js", loader: "moduleLoader" });
  });
});

describe("buildWebExtensionPack", () => {
  it("copies the whole package and writes web-ext.json + a manifest", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ name: "demo", main: "lib/index.js" }));
    write(root, "lib/index.js", "import fs from 'node:fs'\n");
    write(root, "lib/client.js", "window.__ModuleLoader__.load({ id: 'demo', factory: () => ({}) })");
    // The script loads this by relative path at runtime — dropping it means a
    // broken image, so the converter must not prune.
    fs.writeFileSync(path.join(root, "lib/whale.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const out = path.join(tmp(), "pack");
    const built = buildWebExtensionPack(root, meta, out);
    expect(built).not.toBeNull();
    expect(built!.extension).toEqual({
      id: "hub.dsh-demo",
      name: "Demo",
      version: "1.2.3",
      entry: "lib/client.js",
      loader: "moduleLoader",
      assetsDir: "lib",
    });
    expect(fs.existsSync(path.join(out, "lib/whale.png"))).toBe(true);
    expect(fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8")).toContain('id = "hub.dsh-demo"');
    // Round-trip: the installer reads the manifest back to build the script URL.
    expect(readWebExtension(out)?.entry).toBe("lib/client.js");
  });

  it("returns null instead of writing an empty pack", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.js" }));
    write(root, "lib/index.js", "import fs from 'node:fs'\n");
    const out = path.join(tmp(), "pack");
    expect(buildWebExtensionPack(root, meta, out)).toBeNull();
    expect(fs.existsSync(path.join(out, "web", "web-ext.json"))).toBe(false);
  });

  it("drops vendor and test directories from the shipped pack", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ name: "demo" }));
    write(root, "client.js", "window.__ModuleLoader__.load({ id: 'demo', factory: () => ({}) })");
    write(root, "node_modules/dep/index.js", "module.exports = 1\n");
    write(root, "tests/client.test.js", "it('x', () => {})\n");

    const out = path.join(tmp(), "pack");
    buildWebExtensionPack(root, meta, out);
    expect(fs.existsSync(path.join(out, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(out, "tests"))).toBe(false);
    expect(fs.existsSync(path.join(out, "client.js"))).toBe(true);
  });

  it("gives an interface plugin its resident host process, else the panel can never connect", () => {
    const root = tmp();
    write(
      root,
      "package.json",
      JSON.stringify({
        name: "dsh-whale-pond",
        main: "lib/index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" }, client: { entry: "lib/client.js" } },
      }),
    );
    write(
      root,
      "lib/index.js",
      [
        "export function apply(ctx) {",
        "  ctx.webServer.register({ method: 'GET', path: '/api/whale', handler (req, res) { res.end('ok') } })",
        "  ctx.webServer.get('/api/state', async () => ({ ok: true }))",
        "}",
      ].join("\n"),
    );
    write(root, "lib/client.js", "window.__ModuleLoader__.load({ id: 'pond', factory: () => ({}) })");
    write(
      root,
      "cordis.patch.yml",
      ["- insert:", "    - id: ui-whale-pond", "      name: dsh-whale-pond", "      config:", "        theme: warm", ""].join("\n"),
    );

    const out = path.join(tmp(), "pack");
    const built = buildWebExtensionPack(root, meta, out);

    // `${bridge}` 而不是复制的脚本：插件升级后路径仍然有效。
    expect(built!.appId).toBe("hub.dsh-demo-host");
    const toml = fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8");
    expect(toml).toContain("[[contributions.apps]]");
    expect(toml).toContain('args = ["${bridge}", "--root", "${plugin}", "--host"]');
    expect(toml).toContain("host_routes = 2");

    const apps = parsePluginManifest(toml).contributions?.apps ?? [];
    expect(apps.map((app) => app.id)).toEqual(["hub.dsh-demo-host"]);
    expect(apps[0]!.command).toBe("${node}");
    // patch 里能转的标量落成包内默认值，桥按插件自己的 namespace 读。
    const settings = JSON.parse(fs.readFileSync(path.join(out, "dsh-settings.json"), "utf8"));
    expect(settings).toEqual({ "ui-whale-pond": { theme: "warm" } });
  });

  it("leaves out the host app when the package registers no routes", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ name: "demo", main: "lib/index.js" }));
    write(root, "lib/index.js", "export function apply(ctx) { ctx.tools.register({ name: 'x' }) }\n");
    write(root, "lib/client.js", "window.__ModuleLoader__.load({ id: 'demo', factory: () => ({}) })");

    const out = path.join(tmp(), "pack");
    expect(buildWebExtensionPack(root, meta, out)!.appId).toBeNull();
    expect(fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8")).not.toContain("contributions.apps");
  });
});
