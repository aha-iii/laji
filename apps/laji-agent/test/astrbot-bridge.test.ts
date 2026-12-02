import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { expandMcpEntry, expandPlaceholders, resolveBridgeScript } from "../src/main/dsh-bridge";
import { resolveAstrbotBridgeScript } from "../src/main/astrbot-bridge";
import {
  buildPackFromTree,
  parseAstrbotMetadata,
  RemotePluginError,
  renderManifest,
} from "../src/main/plugin-remote";
import { parsePluginManifest } from "../src/shared/plugin-manifest";

const created: string[] = [];

function tempDir(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `laji-astrbot-${tag}-`));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* venv 目录 Windows 上偶发句柄未放，尽力而为 */
    }
  }
});

const FIXTURE = path.join(__dirname, "fixtures", "astrbot-demo");

describe("resolveAstrbotBridgeScript", () => {
  it("locates the python bridge next to the dsh bridge", () => {
    expect(resolveAstrbotBridgeScript()).toContain("astrbot-bridge.py");
    expect(fs.existsSync(resolveAstrbotBridgeScript())).toBe(true);
    // 两座桥在同一个目录，打包/asarUnpack 规则共用一份
    expect(path.dirname(resolveAstrbotBridgeScript())).toBe(path.dirname(resolveBridgeScript()));
  });
});

describe("parseAstrbotMetadata", () => {
  it("reads the flat scalar fields", () => {
    const md = parseAstrbotMetadata(FIXTURE);
    expect(md.name).toBe("laji_demo_bridge");
    expect(md.desc).toBe("桥自测用的最小 AstrBot 插件");
    expect(md.version).toBe("0.1.0");
    expect(md.author).toBe("Laji");
  });

  it("returns blanks for a missing metadata.yaml", () => {
    const root = tempDir("nometa");
    expect(parseAstrbotMetadata(root)).toEqual({ name: "", desc: "", version: "", author: "" });
  });
});

describe("renderManifest (python bridge)", () => {
  it("writes the python placeholders, not ELECTRON_RUN_AS_NODE", () => {
    const text = renderManifest(
      { id: "hub.astrbot-x", name: "X", version: "1.0.0", description: "d" },
      { bridge: { tools: ["echo"], routes: 0 }, bridgeRuntime: "python", origin: { source: "astrbot" } },
    );
    expect(text).toContain('command = "${python}"');
    expect(text).toContain('args = ["${bridge-py}", "--root", "${plugin}"]');
    expect(text).not.toContain("ELECTRON_RUN_AS_NODE");
    expect(text).toContain('bridge_runtime = "python"');
    expect(text).toContain('source = "astrbot"');
    expect(text).toContain("bridge_tools = [\"echo\"]");
    // 桥在本机跑第三方代码，权限声明与 node 桥同一档
    expect(text).toContain("process = true");
  });

  it("keeps the node placeholders when no runtime is given", () => {
    const text = renderManifest(
      { id: "dsh-x", name: "X", version: "1.0.0", description: "d" },
      { bridge: { tools: ["t1"], routes: 2 } },
    );
    expect(text).toContain('command = "${node}"');
    expect(text).toContain('args = ["${bridge}", "--root", "${plugin}"]');
    expect(text).toContain('env = { ELECTRON_RUN_AS_NODE = "1" }');
    expect(text).not.toContain("bridge_runtime");
  });
});

describe("expandMcpEntry (${python})", () => {
  it("resolves the interpreter and prepends launcher args", () => {
    const expanded = expandMcpEntry(
      { command: "${python}", args: ["${bridge-py}", "--root", "${plugin}"] },
      "/tmp/plugin-dir",
    );
    // 命令已解析（不是字面占位符）；--root 已指向插件目录
    expect(expanded.command).not.toContain("${");
    expect(expanded.args[expanded.args.length - 1]).toBe("/tmp/plugin-dir");
    expect(expanded.args).toContain(resolveAstrbotBridgeScript());
    expect(expanded.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(expanded.useHostNode).toBe(false);
  });

  it("still expands node entries with ELECTRON_RUN_AS_NODE", () => {
    const expanded = expandMcpEntry(
      { command: "${node}", args: ["${bridge}", "--root", "${plugin}"] },
      "/tmp/plugin-dir",
    );
    expect(expanded.command).not.toContain("${");
    expect(expanded.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(expanded.useHostNode).toBe(true);
  });

  it("expandPlaceholders rewrites ${bridge-py} like ${bridge}", () => {
    expect(expandPlaceholders("${bridge-py}", "/p")).toBe(resolveAstrbotBridgeScript());
    expect(expandPlaceholders("${bridge}", "/p")).toBe(resolveBridgeScript());
  });
});

describe("buildPackFromTree (astrbot bridge)", () => {
  it("converts the fixture plugin into a bridged pack", () => {
    const out = path.join(tempDir("pack"), "pack");
    const res = buildPackFromTree(
      FIXTURE,
      { id: "hub.astrbot-demo", name: "Demo", version: "0.1.0", description: "" },
      out,
    );
    expect(res.skills).toEqual([]);
    expect(res.bridge.length).toBe(3);
    expect(res.bridge).toContain("echo");
    expect(res.bridge).toContain("get_weather");

    // 整树复制：main.py / metadata.yaml 都在包里
    expect(fs.existsSync(path.join(out, "main.py"))).toBe(true);
    expect(fs.existsSync(path.join(out, "metadata.yaml"))).toBe(true);

    // manifest 是真解析器吃得下的合法包：桥工具进 [[contributions.mcp]]
    const manifest = parsePluginManifest(fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8"));
    expect(manifest.plugin.id).toBe("hub.astrbot-demo");
    expect(manifest.contributions?.mcp ?? []).toHaveLength(1);
    const mcp = (manifest.contributions?.mcp ?? [])[0]!;
    expect(mcp.transport).toBe("stdio");
    expect(mcp.command).toBe("${python}");
  });

  it("refuses a handler-less astrbot repo with the bridge's own reason", () => {
    const root = tempDir("nohandlers");
    fs.writeFileSync(path.join(root, "main.py"), "print(1)\n", "utf8");
    fs.writeFileSync(path.join(root, "metadata.yaml"), "name: x\nversion: 1\n", "utf8");
    try {
      buildPackFromTree(root, { id: "hub.astrbot-x", name: "X", version: "1", description: "" }, path.join(tempDir("nohandlers-out"), "p"));
      expect.unreachable("should have refused");
    } catch (e) {
      expect(e).toBeInstanceOf(RemotePluginError);
      expect((e as RemotePluginError).kind).toBe("bot-runtime");
      expect((e as Error).message).toContain("Python 桥");
    }
  });

  it("reports missing third-party deps as a load failure", () => {
    const root = tempDir("badimport");
    fs.writeFileSync(path.join(root, "main.py"), "import definitely_not_installed_pkg_xyz\n", "utf8");
    fs.writeFileSync(path.join(root, "metadata.yaml"), "name: x\n", "utf8");
    try {
      buildPackFromTree(root, { id: "hub.astrbot-y", name: "Y", version: "1", description: "" }, path.join(tempDir("badimport-out"), "p"));
      expect.unreachable("should have refused");
    } catch (e) {
      expect(e).toBeInstanceOf(RemotePluginError);
      expect((e as RemotePluginError).kind).toBe("bot-runtime");
      expect((e as Error).message).toContain("import");
    }
  });
});
