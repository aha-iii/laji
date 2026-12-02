// DSH 包「先读后装」的判定层。
//
// 这三支函数决定两件用户能感觉到的事：
//   • 界面插件的宿主半要不要常驻（漏了 = 面板永远连不上，红字说端口没人听）；
//   • 装之前能不能说清「差什么」（差 = 装完只亮一半，用户以为插件坏了）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { findHostEntryRel, readDshMeta, scanHostModules, scanHostServices, summarizeCordisPatch } from "../src/main/dsh-adapt";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "laji-dsh-adapt-"));
}

function write(root: string, rel: string, body: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf8");
}

describe("readDshMeta", () => {
  it("returns an empty shape for a package with no dsh field", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ name: "plain", main: "index.js" }));

    expect(readDshMeta(root)).toEqual({
      raw: null,
      clientInject: [],
      clientEntry: null,
      bundlePatch: null,
      compatibility: {},
    });
  });

  it("reads the official client/bundle/compatibility shape", () => {
    const root = tmp();
    write(
      root,
      "package.json",
      JSON.stringify({
        name: "dsh-pet",
        main: "lib/index.js",
        dsh: {
          bundle: { patch: "./cordis.patch.yml" },
          compatibility: { dsh: ">=0.9" },
          client: { inject: ["@deepseek-ai/dsh-client-connection"], platform: "web" },
        },
      }),
    );

    const meta = readDshMeta(root);
    expect(meta.clientInject).toEqual(["@deepseek-ai/dsh-client-connection"]);
    expect(meta.bundlePatch).toBe("./cordis.patch.yml");
    expect(meta.compatibility).toEqual({ dsh: ">=0.9" });
    // 官方的 client 段没有 entry：入口要靠探测，不能凭空造一个。
    expect(meta.clientEntry).toBeNull();
  });

  it("accepts dsh.client as a bare string and as { entry }", () => {
    const asString = tmp();
    write(asString, "package.json", JSON.stringify({ dsh: { client: "./ui/boot.js" } }));
    expect(readDshMeta(asString).clientEntry).toBe("./ui/boot.js");

    const asObject = tmp();
    write(asObject, "package.json", JSON.stringify({ dsh: { client: { entry: "lib/client.js" } } }));
    expect(readDshMeta(asObject).clientEntry).toBe("lib/client.js");
  });
});

describe("summarizeCordisPatch", () => {
  it("treats the real whale-pond patch as a roster insert, not a capability gap", () => {
    const root = tmp();
    write(
      root,
      "cordis.patch.yml",
      [
        "# dsh-whale-pond — 小鲸鱼壁纸插件的 profile patch 层。",
        "- insert:",
        "    - id: ui-whale-pond",
        "      name: 'dsh-whale-pond'",
        "",
      ].join("\n"),
    );

    const summary = summarizeCordisPatch(root, "cordis.patch.yml");
    expect(summary.inserts).toEqual(["ui-whale-pond"]);
    expect(summary.unsupported).toEqual([]);
    expect(summary.settings).toEqual({});
  });

  it("converts scalar config into settings defaults keyed by entry id", () => {
    const root = tmp();
    write(
      root,
      "cordis.patch.yml",
      [
        "- insert:",
        "    - id: dsh-pet",
        "      name: dsh-pet",
        "      config:",
        "        theme: warm",
        "        scale: 1.5",
        "        showTips: false",
        "        nested:",
        "          inner: 1",
        "",
      ].join("\n"),
    );

    const summary = summarizeCordisPatch(root, "cordis.patch.yml");
    expect(summary.settings["dsh-pet"]).toEqual({ theme: "warm", scale: 1.5, showTips: false });
    // 嵌套结构不是标量：不静默转成 "[object Object]"，记进缺口。
    expect(summary.unsupported.some((line) => line.includes("nested"))).toBe(true);
  });

  it("records patch actions it cannot honour instead of dropping them", () => {
    const root = tmp();
    write(root, "cordis.patch.yml", ["- update:", "    - id: dsh-pet", "      name: renamed", ""].join("\n"));

    const summary = summarizeCordisPatch(root, "cordis.patch.yml");
    expect(summary.inserts).toEqual([]);
    expect(summary.unsupported.some((line) => line.includes("update"))).toBe(true);
  });

  it("reports a missing patch file rather than pretending it was empty", () => {
    const root = tmp();
    const summary = summarizeCordisPatch(root, "./cordis.patch.yml");
    expect(summary.unsupported.some((line) => line.includes("缺失"))).toBe(true);
  });
});

describe("scanHostServices", () => {
  it("flags host services the bridge cannot provide", () => {
    const root = tmp();
    write(
      root,
      "index.js",
      [
        "export const inject = ['tools', 'agents']",
        "export function apply(ctx) {",
        "  ctx.tools.register({ name: 'x' })",
        "  ctx.agents.list()",
        "}",
      ].join("\n"),
    );

    const scan = scanHostServices(root, "index.js");
    expect(scan.used).toEqual(["agents", "tools"]);
    expect(scan.missing).toEqual(["agents"]);
  });

  it("does not count plugin-private context properties as missing services", () => {
    const root = tmp();
    write(root, "index.js", "export function apply(ctx) { ctx.petState = 1; ctx.webServer.get('/a', () => ({})) }\n");

    const scan = scanHostServices(root, "index.js");
    expect(scan.missing).toEqual([]);
    expect(scan.used).toEqual(["webServer"]);
  });

  it("counts the downgraded services as provided, so installing is not offered as impossible", () => {
    const root = tmp();
    write(root, "index.js", "export function apply(ctx) { ctx.waterfall('before', {}) }\n");

    expect(scanHostServices(root, "index.js").missing).toEqual([]);
  });
});

describe("scanHostModules", () => {
  it("names the packages the bridge cannot stand in for", () => {
    const root = tmp();
    write(
      root,
      "lib/index.js",
      [
        'import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";',
        'import { credentialRef } from "@deepseek-ai/dsh-credentials";',
        'const sdk = await import("@deepseek-ai/dsh-llm");',
        'const react = require("react");',
      ].join("\n"),
    );

    const scan = scanHostModules(root, "lib/index.js");
    expect(scan.used).toEqual(["@deepseek-ai/dsh-credentials", "@deepseek-ai/dsh-home-paths", "@deepseek-ai/dsh-llm"]);
    // credentials 有尾身，另两个没有 —— 这两个一 import 就是 ERR_MODULE_NOT_FOUND。
    expect(scan.missing).toEqual(["@deepseek-ai/dsh-home-paths", "@deepseek-ai/dsh-llm"]);
  });

  it("counts the stubbed names as provided", () => {
    const root = tmp();
    write(
      root,
      "index.js",
      ['import Schema from "@deepseek-ai/schemastery";', 'import { Context } from "@deepseek-ai/cordis";'].join("\n"),
    );

    expect(scanHostModules(root, "index.js").missing).toEqual([]);
  });

  it("stays quiet when there is no host entry", () => {
    expect(scanHostModules(tmp(), null)).toEqual({ used: [], missing: [] });
  });
});

describe("findHostEntryRel", () => {
  it("prefers package.json main over the conventions", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ main: "lib/index.js" }));
    write(root, "lib/index.js", "export function apply() {}\n");
    write(root, "index.js", "export function apply() {}\n");

    expect(findHostEntryRel(root)).toBe("lib/index.js");
  });

  it("returns null for a client-only package", () => {
    const root = tmp();
    write(root, "package.json", JSON.stringify({ name: "client-only" }));
    write(root, "lib/client.js", "window.__ModuleLoader__.load({})");

    expect(findHostEntryRel(root)).toBeNull();
  });
});
