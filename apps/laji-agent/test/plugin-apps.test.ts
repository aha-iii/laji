import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  PluginAppsSupervisor,
  appMatchesPlatform,
  expandAppTokens,
  isPluginHostedExe,
  readEnabledPluginApps,
} from "../src/main/plugin-apps";

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => log,
} as unknown as Logger;

let root = "";
let savedData: string | undefined;
let savedConfig: string | undefined;

function writePlugin(id: string, manifest: string): string {
  const dir = path.join(root, "plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "laji.plugin.toml"), manifest, "utf8");
  return dir;
}

function writeRegistry(entries: Array<{ id: string; dir: string; enabled: boolean }>): void {
  const installed: Record<string, unknown> = {};
  const enabled: Record<string, boolean> = {};
  for (const e of entries) {
    installed[e.id] = {
      version: "1.0.0",
      path: e.dir,
      installedAt: new Date(0).toISOString(),
      contributions: { skills: [], mcp: [], rules: [], workbench: [], context_layers: [], experts: [] },
    };
    enabled[e.id] = e.enabled;
  }
  fs.writeFileSync(path.join(root, "plugins-registry.json"), JSON.stringify({ installed, enabled }), "utf8");
}

const MANIFEST = `
[plugin]
id = "com.example.pet"
name = "Pet"
version = "1.0.0"

[[contributions.apps]]
id = "pet"
name = "Desk Pet"
command = "\${env:LAJI_TEST_PET_EXE}"
args = ["--flag"]
autostart = true
`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-plugin-apps-"));
  savedData = process.env.LAJI_DATA_DIR;
  savedConfig = process.env.LAJI_CONFIG_DIR;
  process.env.LAJI_DATA_DIR = root;
  process.env.LAJI_CONFIG_DIR = root;
  process.env.LAJI_TEST_PET_EXE = process.execPath;
});

afterEach(() => {
  new PluginAppsSupervisor(log).stopAll();
  process.env.LAJI_DATA_DIR = savedData;
  process.env.LAJI_CONFIG_DIR = savedConfig;
  delete process.env.LAJI_TEST_PET_EXE;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("readEnabledPluginApps", () => {
  it("expands tokens and keeps only enabled plugins", () => {
    const on = writePlugin("pet-on", MANIFEST);
    const off = writePlugin("pet-off", MANIFEST);
    writeRegistry([
      { id: "pet-on", dir: on, enabled: true },
      { id: "pet-off", dir: off, enabled: false },
    ]);

    const specs = readEnabledPluginApps(log);
    expect(specs).toHaveLength(1);
    expect(specs[0]?.pluginId).toBe("pet-on");
    expect(specs[0]?.command).toBe(process.execPath);
    expect(specs[0]?.args).toEqual(["--flag"]);
    expect(specs[0]?.autostart).toBe(true);
    expect(specs[0]?.key).toBe("pet-on::pet");
  });

  it("returns nothing when the registry is missing", () => {
    expect(readEnabledPluginApps(log)).toEqual([]);
  });

  it("leaves ${plugin} expansion to the supervisor", () => {
    expect(expandAppTokens("${plugin}/bin/pet.exe", "C:/p")).toBe("C:/p/bin/pet.exe");
  });

  it("expands ${node} to the host's own Node runtime", () => {
    expect(expandAppTokens("${node}", "C:/p")).toBe(process.execPath);
  });

  it("marks apps that run on the host Node runtime", () => {
    const dir = writePlugin(
      "pet-node",
      `
[plugin]
id = "com.example.pet-node"
name = "Pet"
version = "1.0.0"

[[contributions.apps]]
id = "srv"
command = "\${node}"
args = ["lib/host.mjs"]
`.trim(),
    );
    writeRegistry([{ id: "pet-node", dir, enabled: true }]);

    const specs = readEnabledPluginApps(log);
    expect(specs).toHaveLength(1);
    expect(specs[0]?.command).toBe(process.execPath);
    expect(specs[0]?.useHostNode).toBe(true);
  });

  it("skips an absolute command that does not exist", () => {
    // Release 包按平台带 `bin/`，在别的平台上解出来就没有可执行文件；
    // 这种条目必须安静跳过，而不是每轮 sync 白 spawn 一次再报 ENOENT。
    const dir = writePlugin(
      "pet-missing",
      `
[plugin]
id = "com.example.pet-missing"
name = "Pet"
version = "1.0.0"

[[contributions.apps]]
id = "pet"
command = "\${plugin}/bin/nope.exe"
`.trim(),
    );
    writeRegistry([{ id: "pet-missing", dir, enabled: true }]);

    expect(readEnabledPluginApps(log)).toEqual([]);
  });
});

describe("PluginAppsSupervisor", () => {
  it("spawns declared apps and stops them on demand", async () => {
    const dir = writePlugin("pet-on", MANIFEST);
    writeRegistry([{ id: "pet-on", dir, enabled: true }]);
    process.env.LAJI_TEST_PET_EXE = process.execPath;

    const sup = new PluginAppsSupervisor(log);
    sup.sync();
    const running = sup.status();
    expect(running).toHaveLength(1);
    expect(running[0]?.running).toBe(true);
    expect(isPluginHostedExe(process.execPath)).toBe(true);

    sup.stopAll();
    await new Promise((r) => setTimeout(r, 300));
    expect(isPluginHostedExe(process.execPath)).toBe(false);
  });

  /**
   * 插件子进程必须能拿到插件根：桌宠靠它发现 aboutme-pets 的 `characters/`。
   * 打包成 exe 后 `__file__` 附近没有 `plugins` 目录，只能由宿主注入。
   */
  it("passes the plugins root to plugin processes as LAJI_PLUGINS_DIR", async () => {
    const dir = writePlugin(
      "env-probe",
      `
[plugin]
id = "com.example.env-probe"
name = "Env probe"
version = "1.0.0"

[[contributions.apps]]
id = "probe"
command = "\${node}"
args = ["-e", "require('fs').writeFileSync('plugins-dir.txt', process.env.LAJI_PLUGINS_DIR || '<unset>')"]
workdir = "\${plugin}"
autostart = true
`.trim(),
    );
    writeRegistry([{ id: "env-probe", dir, enabled: true }]);

    const sup = new PluginAppsSupervisor(log);
    try {
      sup.sync();
      const out = path.join(dir, "plugins-dir.txt");
      await waitFor(() => fs.existsSync(out), 10_000);
      expect(fs.readFileSync(out, "utf8").trim()).toBe(path.join(root, "plugins"));
    } finally {
      sup.stopAll();
    }
  }, 20_000);

  /**
   * 卸载报 `EPERM` 的那条路。插件程序是以插件目录为 `cwd` 起来的，Windows 上
   * “目录是别人的工作目录”会让 `rm` 返回共享冲突；`stopPluginAndWait` 必须在返回前
   * 让子进程真的退出，否则调用方紧接着删目录会拿到同一个错误。
   */
  it.runIf(process.platform === "win32")(
    "stopPluginAndWait frees the directory the app holds as cwd",
    async () => {
      const dir = writePlugin(
        "notify",
        `
[plugin]
id = "com.example.notify"
name = "Notify"
version = "1.0.0"

[[contributions.apps]]
id = "host"
command = "\${node}"
args = ["-e", "require('fs').writeFileSync('ready.txt','1');setInterval(()=>{},1000)"]
workdir = "\${plugin}"
autostart = true
`.trim(),
      );
      writeRegistry([{ id: "notify", dir, enabled: true }]);

      const sup = new PluginAppsSupervisor(log);
      try {
        sup.sync();
        // 等子进程把 `cwd` 落到插件目录上：它自己会在那里写 ready.txt。
        await waitFor(() => fs.existsSync(path.join(dir, "ready.txt")), 10_000);

        // 基线：进程还活着时目录删不掉——这就是用户看到的 EPERM。
        expect(() => fs.rmSync(dir, { recursive: true, force: true })).toThrow();
        expect(fs.existsSync(dir)).toBe(true);

        await sup.stopPluginAndWait("notify");

        expect(() => fs.rmSync(dir, { recursive: true, force: true })).not.toThrow();
        expect(fs.existsSync(dir)).toBe(false);
      } finally {
        sup.stopAll();
      }
    },
    20_000,
  );
});

describe("platform gating", () => {
  it("matches os, os-arch and comma-separated lists", () => {
    expect(appMatchesPlatform(undefined, "darwin", "arm64")).toBe(true);
    expect(appMatchesPlatform("*", "darwin", "arm64")).toBe(true);
    expect(appMatchesPlatform("darwin", "darwin", "arm64")).toBe(true);
    expect(appMatchesPlatform("darwin-arm64", "darwin", "arm64")).toBe(true);
    expect(appMatchesPlatform("win32, darwin", "darwin", "arm64")).toBe(true);
    expect(appMatchesPlatform("win32", "darwin", "arm64")).toBe(false);
    // 同一 OS 的另一个架构不该蒙到：这是「装了 arm 包在 x64 上跑不起来」的旧坑。
    expect(appMatchesPlatform("darwin-x64", "darwin", "arm64")).toBe(false);
  });

  it("drops the entry declared for another platform instead of warning every sync", () => {
    const dir = writePlugin("pet", `${MANIFEST}platform = "plan9"\n`);
    writeRegistry([{ id: "pet", dir, enabled: true }]);
    expect(readEnabledPluginApps(log)).toHaveLength(0);
  });

  it("keeps the entry that names this platform", () => {
    const dir = writePlugin("pet", `${MANIFEST}platform = "${process.platform}"\n`);
    writeRegistry([{ id: "pet", dir, enabled: true }]);
    expect(readEnabledPluginApps(log).map((s) => s.appId)).toEqual(["pet"]);
  });

  it("expands platform tokens so one manifest can point at either build", () => {
    const tag = `${process.platform}-${process.arch}`;
    expect(expandAppTokens("${plugin}/bin/${platform}/pet", "/p")).toBe(`/p/bin/${tag}/pet`);
    expect(expandAppTokens("${os}/${arch}", "/p")).toBe(`${process.platform}/${process.arch}`);
  });
});

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 50));
  }
}
