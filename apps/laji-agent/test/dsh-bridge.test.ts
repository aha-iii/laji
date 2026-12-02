import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { expandMcpEntry, probeBridge, resolveBridgeScript, scanCredentialHints } from "../src/main/dsh-bridge";
import { buildPackFromTree, renderManifest } from "../src/main/plugin-remote";
import { parsePluginManifest } from "../src/shared/plugin-manifest";

const created: string[] = [];

function tempDir(tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `laji-${tag}-`));
  created.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/** 一个最小的 dsh 宿主侧插件：导出 apply，往 ctx.tools 注册一只工具。 */
function writeFakeToolPlugin(root: string): void {
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fake-dsh-tool", version: "1.0.0", type: "module", main: "index.js", dsh: { bundle: {} } }, null, 2),
  );
  fs.writeFileSync(
    path.join(root, "index.js"),
    `export const name = "fake-tool";
export const inject = ["tools"];

export function apply(ctx) {
  ctx.tools.register({
    name: "demo_echo",
    description: "echo back the text",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(args) {
      return "echo:" + String(args.text);
    },
  });
}
`,
  );
}

describe("dsh bridge script", () => {
  it("is shipped next to the app sources", () => {
    const script = resolveBridgeScript();
    expect(fs.existsSync(script), `missing bridge: ${script}`).toBe(true);
  });

  it("loads a plugin and reports the tools it registers", () => {
    const root = tempDir("bridge-probe");
    writeFakeToolPlugin(root);
    const probe = probeBridge(root);
    expect(probe.error).toBeUndefined();
    expect(probe.ok).toBe(true);
    expect(probe.tools.map((t) => t.name)).toEqual(["demo_echo"]);
    expect(probe.tools[0]!.inputSchema).toMatchObject({ type: "object" });
  });

  it("fails loudly when the entry does not export apply()", () => {
    const root = tempDir("bridge-noapply");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", main: "index.js" }));
    fs.writeFileSync(path.join(root, "index.js"), "module.exports = { hello: 1 };\n");
    const probe = probeBridge(root);
    expect(probe.ok).toBe(false);
    expect(probe.error ?? "").toMatch(/apply/);
  });
});

/** 通过 stdio 跑一次真实的 MCP 往返。 */
function askBridge(root: string, messages: unknown[], timeoutMs = 20_000): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [resolveBridgeScript(), "--root", root], {
      cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies: unknown[] = [];
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`bridge timed out; stderr=${stderr.slice(-400)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line !== "") replies.push(JSON.parse(line));
      }
      if (replies.length >= messages.length) {
        clearTimeout(timer);
        child.kill();
        resolve(replies);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

describe("MCP surface", () => {
  it("answers initialize / tools/list / tools/call", async () => {
    const root = tempDir("bridge-mcp");
    writeFakeToolPlugin(root);
    const replies = (await askBridge(root, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "demo_echo", arguments: { text: "hi" } } },
    ])) as Array<{ id: number; result?: Record<string, unknown> }>;

    const byId = new Map(replies.map((r) => [r.id, r.result]));
    expect((byId.get(1) as { protocolVersion: string }).protocolVersion).toBeTruthy();
    const tools = (byId.get(2) as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["demo_echo"]);
    const call = byId.get(3) as { content: Array<{ text: string }>; isError: boolean };
    expect(call.isError).toBe(false);
    expect(call.content[0]!.text).toBe("echo:hi");
  });

  it("reports a throwing tool as an error result, not a dead server", async () => {
    const root = tempDir("bridge-throw");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "boom", version: "1.0.0", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(
      path.join(root, "index.js"),
      `export function apply(ctx) {
  ctx.tools.register({ name: "boom", description: "always fails", async execute() { throw new Error("kaboom"); } });
}
`,
    );
    const replies = (await askBridge(root, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "boom", arguments: {} } },
    ])) as Array<{ id: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }>;
    const call = replies.find((r) => r.id === 2)!.result!;
    expect(call.isError).toBe(true);
    expect(call.content![0]!.text).toContain("kaboom");
  });
});

describe("manifest for a bridged pack", () => {
  it("declares the MCP server, the permission and the tool names", () => {
    const root = tempDir("bridge-pack");
    writeFakeToolPlugin(root);
    const outDir = path.join(tempDir("bridge-out"), "pack");
    const built = buildPackFromTree(
      root,
      { id: "hub.fake-tool", name: "Fake Tool", version: "1.0.0", description: "demo" },
      outDir,
    );

    expect(built.bridge).toEqual(["demo_echo"]);
    const text = fs.readFileSync(path.join(outDir, "laji.plugin.toml"), "utf8");
    const manifest = parsePluginManifest(text);

    expect(manifest.permissions?.process).toBe(true);
    expect(manifest.contributions?.mcp?.[0]?.command).toBe("${node}");
    expect(manifest.contributions?.mcp?.[0]?.args).toEqual(["${bridge}", "--root", "${plugin}"]);
    expect(manifest.contributions?.mcp?.[0]?.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  });

  it("expands ${node} to the host binary and adds ELECTRON_RUN_AS_NODE", () => {
    const expanded = expandMcpEntry(
      { command: "${node}", args: ["${bridge}", "--root", "${plugin}"], env: { ELECTRON_RUN_AS_NODE: "1" } },
      "/plugins/x/1.0.0",
    );
    expect(expanded.command).toBe(process.execPath);
    expect(expanded.args[0]).toBe(resolveBridgeScript());
    expect(expanded.args[2]).toBe("/plugins/x/1.0.0");
    expect(expanded.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(expanded.useHostNode).toBe(true);
  });

  it("escapes quotes so the manifest survives a round trip", () => {
    const text = renderManifest(
      { id: "a.b", name: 'He said "hi"', version: "1.0.0", description: "line1\nline2" },
      { skills: ["s1"] },
    );
    const parsed = parsePluginManifest(text);
    expect(parsed.plugin.name).toBe('He said "hi"');
    expect(parsed.plugin.description).toBe("line1\nline2");
    expect(parsed.contributions?.skills).toEqual([{ path: "skills/s1/SKILL.md" }]);
  });
});

describe("credential hints", () => {
  it("collects the names a plugin asks for", () => {
    const root = tempDir("bridge-secrets");
    fs.writeFileSync(
      path.join(root, "index.js"),
      `import { credentialRef } from "@deepseek-ai/dsh-credentials";
const REF = credentialRef("DEEPSEEK_PLATFORM_TOKEN");
const fallback = process.env.OPENCODE_GO_API_KEY;
`,
    );
    expect(scanCredentialHints(root).sort()).toEqual(["DEEPSEEK_PLATFORM_TOKEN", "OPENCODE_GO_API_KEY"]);
  });
});
