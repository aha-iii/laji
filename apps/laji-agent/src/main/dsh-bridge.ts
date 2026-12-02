// Desktop side of the dsh bridge (see `static/bridge/dsh-bridge.mjs`).
//
// Two jobs:
//   1. say where the bridge script lives, in dev and inside a packaged asar;
//   2. ask a plugin what it would register — used at install time to prove the
//      package actually runs here before the user is told it installed.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { pythonLaunchForPlugin, resolveAstrbotBridgeScript } from "./astrbot-bridge";

export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface BridgeProbe {
  ok: boolean;
  tools: BridgeTool[];
  /** 插件注册的 HTTP 路由条数（界面类插件的服务端半边）。 */
  routes: number;
  /** 插件注册的斜杠命令：Laji 没有命令面，只能记账。 */
  commands?: string[];
  /** 桥能接住但语义降级的服务名（commands / waterfall / llm …）。 */
  degraded?: string[];
  /** 失败时的最后几行 stderr —— 让「装了没用」有据可查。 */
  error?: string;
}

/**
 * 宿主侧桥真正能提供的服务面。
 *
 * 必须与 `static/bridge/dsh-bridge.mjs` 的 `SUPPORTED` 保持同步：那边多一个、
 * 这边少一个，静态探针就会把一个本来跑得起来的插件判成缺能力。
 */
export const BRIDGE_HOST_SERVICES = [
  "tools",
  "settings",
  "credentials",
  "effect",
  "inject",
  "logger",
  "webServer",
  "on",
  "once",
  "emit",
  "get",
  "set",
  "provide",
  "commands",
  "waterfall",
  "llm",
  "state",
] as const;

/** 接了但行为降级的服务，安装时要如实告诉用户。 */
export const BRIDGE_DEGRADED_SERVICES = ["commands", "waterfall", "llm", "state"] as const;

const SCRIPT_NAME = "dsh-bridge.mjs";

/**
 * Locate the bundled bridge script.
 *
 * `dist/bridge/` is emitted by esbuild next to `dist/main/`, and is listed in
 * electron-builder's `asarUnpack` — a script we hand to an external Node process
 * must be a real file, so the asar path is rewritten to `app.asar.unpacked`.
 */
export function resolveBridgeScript(): string {
  const override = process.env.LAJI_BRIDGE_SCRIPT;
  if (override !== undefined && override.trim() !== "" && fs.existsSync(override)) return override;
  const candidates = [
    path.join(__dirname, "..", "bridge", SCRIPT_NAME),
    // Dev: `src/main` is the module dir, the source tree keeps the script in static/.
    path.join(__dirname, "..", "..", "static", "bridge", SCRIPT_NAME),
    path.join(__dirname, "..", "..", "bridge", SCRIPT_NAME),
  ].map((p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`));
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]!;
}

/** How the engine should launch the bridge for a plugin directory. */
export function bridgeCommand(pluginDir: string): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: process.execPath,
    args: [resolveBridgeScript(), "--root", pluginDir],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

/**
 * 清单里的占位符展开。
 *
 * `${node}` → 宿主自带的 Node（Electron 二进制 + `ELECTRON_RUN_AS_NODE`），
 * `${bridge}` → 桥脚本，`${plugin}` → 插件安装目录；
 * `${python}` / `${bridge-py}` → Python 桥（AstrBot 插件）的解释器与脚本。
 *
 * 为什么要占位符而不是写死绝对路径：包缓存里那份 manifest 会被重复使用，
 * 而 `process.execPath` 在应用升级后会变（`app-1.7.3/` → `app-1.8.0/`）。
 * 写死 = 升级后所有桥接插件的 MCP server 一起失效。
 */
export function expandPlaceholders(value: string, pluginDir: string): string {
  return value
    .replace(/\$\{node\}/g, process.execPath)
    .replace(/\$\{bridge\}/g, resolveBridgeScript())
    .replace(/\$\{bridge-py\}/g, resolveAstrbotBridgeScript())
    .replace(/\$\{python\}/g, () => pythonLaunchForPlugin(pluginDir).command)
    .replace(/\$\{plugin\}/g, pluginDir);
}

/** 展开一条 MCP 贡献；`${node}` 会顺带要求 `ELECTRON_RUN_AS_NODE=1`。 */
export function expandMcpEntry(
  entry: { command?: string; args?: string[]; env?: Record<string, string> },
  pluginDir: string,
): { command: string; args: string[]; env: Record<string, string>; useHostNode: boolean } {
  const rawCommand = entry.command ?? "";
  const useHostNode = rawCommand.includes("${node}");
  const usePython = rawCommand.includes("${python}");
  // `py -3` 这类启动器带前置参数：清单 args 之前先拼解释器自己的参数。
  const pythonArgs = usePython ? pythonLaunchForPlugin(pluginDir).args : [];
  const env: Record<string, string> = { ...(entry.env ?? {}) };
  if (useHostNode) env.ELECTRON_RUN_AS_NODE = "1";
  return {
    command: expandPlaceholders(rawCommand, pluginDir),
    args: [...pythonArgs, ...(entry.args ?? []).map((a) => expandPlaceholders(a, pluginDir))],
    env,
    useHostNode,
  };
}

/**
 * Run the plugin's host entry behind the bridge and report what it registers.
 *
 * This is the difference between "installed" and "works": a package that throws
 * on import (missing host service, unparsable module) fails here, at install
 * time, with its own error text — instead of silently doing nothing afterwards.
 */
export function probeBridge(pluginDir: string, timeoutMs = 30_000): BridgeProbe {
  const script = resolveBridgeScript();
  if (!fs.existsSync(script)) {
    return { ok: false, tools: [], routes: 0, error: `bridge script missing: ${script}` };
  }
  const res = spawnSync(process.execPath, [script, "--root", pluginDir, "--list"], {
    cwd: pluginDir,
    timeout: timeoutMs,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  const stderr = res.stderr ?? "";
  const routes = countRoutes(pluginDir);
  if (res.error !== undefined) {
    return { ok: false, tools: [], routes, error: res.error.message };
  }
  const stdout = res.stdout ?? "";
  const start = stdout.indexOf("{");
  if (start < 0) {
    // 退出码要带上：宿主 Electron 的运行时文件不完整时，stderr 只有一句
    // "Invalid file descriptor to ICU data received."，没有退出码根本认不出来。
    const code = res.status ?? (res.signal !== null ? `signal ${res.signal}` : "?");
    const why = lastLine(stderr);
    return { ok: false, tools: [], routes, error: `${why === "" ? "bridge printed no result" : why} (exit ${code})` };
  }
  try {
    const parsed = JSON.parse(stdout.slice(start)) as {
      ok?: boolean;
      tools?: BridgeTool[];
      routes?: number;
      commands?: unknown;
      unsupported?: unknown;
    };
    const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
    const liveRoutes = typeof parsed.routes === "number" ? parsed.routes : routes;
    const commands = Array.isArray(parsed.commands) ? parsed.commands.filter((c): c is string => typeof c === "string") : [];
    const degraded = Array.isArray(parsed.unsupported)
      ? parsed.unsupported.filter((c): c is string => typeof c === "string")
      : [];
    return {
      ok: parsed.ok !== false,
      tools,
      routes: liveRoutes,
      commands,
      degraded,
      error: parsed.ok === false ? lastLine(stderr) : undefined,
    };
  } catch {
    return { ok: false, tools: [], routes, error: lastLine(stderr) || "bridge result was not JSON" };
  }
}

/** `ctx.webServer.register(...)` / `.get(` 计数——不执行插件，只看源码。 */
export function countRoutes(dir: string): number {
  let source = "";
  for (const name of ["index.js", "index.mjs", "lib/index.js", "dist/index.js", "server.js"]) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    try {
      source = fs.readFileSync(file, "utf8");
      break;
    } catch {
      /* unreadable file: fall through */
    }
  }
  if (source === "") return 0;
  const hits = source.match(/webServer\.(register|get|post|route)\(/g);
  return hits === null ? 0 : hits.length;
}

function lastLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const errors = lines.filter((l) => /error|fatal|cannot|failed|not a function/i.test(l));
  return (errors[0] ?? lines[lines.length - 1] ?? "").slice(0, 300);
}

/**
 * Credential names a plugin asks for, so the install prompt can list them.
 *
 * Scans a couple of levels of JS rather than just the entry: a plugin usually
 * reads its key in `src/api.js`, not in `index.js` (that is exactly where the
 * Anspire plugin keeps `ANSPIRE_API_KEY`).
 */
export function scanCredentialHints(dir: string): string[] {
  const names = new Set<string>();
  let budget = 40;
  const walk = (d: string, depth: number) => {
    if (depth > 2 || budget <= 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget <= 0) return;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!/\.(?:m?js|cjs|ts)$/.test(entry.name)) continue;
      budget -= 1;
      let text: string;
      try {
        if (fs.statSync(full).size > 512 * 1024) continue;
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const m of text.matchAll(/credentialRef\(\s*["'`]([A-Z][A-Z0-9_]{2,})["'`]/g)) names.add(m[1]!);
      for (const m of text.matchAll(/credentials\.(?:get|resolve)\(\s*["'`]([A-Z][A-Z0-9_]{2,})["'`]/g)) names.add(m[1]!);
      for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]{3,})/g)) names.add(m[1]!);
    }
  };
  walk(dir, 0);
  return [...names].slice(0, 8);
}
