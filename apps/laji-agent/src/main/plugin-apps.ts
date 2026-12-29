// 长驻插件程序 supervisor：插件 manifest 的 `[[contributions.apps]]` 由主进程托管。
//
// 与 `tools` / `hooks` 的区别是"长驻"：启动一次、常驻后台（桌宠 / 托盘 / 本地服务），
// 插件被禁用、卸载或应用退出时连带停掉。我们只 kill 自己 spawn 的那棵进程树，
// 不碰用户手动打开的实例。
//
// `command` 支持三种占位：`${plugin}` → 插件安装目录，`${env:NAME}` → 环境变量，
// `${node}` → 宿主自带的 Node 运行时（Electron 二进制 + `ELECTRON_RUN_AS_NODE`）。
//
// 为什么不经 `cmd.exe /c node …`：在本项目的 Electron 主进程里 spawn `cmd.exe /c echo hi`
// 都会返回 `The syntax of the command is incorrect.`（exit 1），把 stderr 吞掉后只剩
// "exited (code 1)"，排查代价极高；`${node}` 既绕开 cmd，也不再依赖 PATH 里的 node。

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { parsePluginManifest, pluginManifestFileName } from "../shared/plugin-manifest";
import { resolveBridgeScript } from "./dsh-bridge";
import { pluginsInstallRoot, pluginsRegistryPath } from "./laji-paths";

export interface PluginAppSpec {
  /** `<pluginId>::<appId>`，同步/停止时的稳定键。 */
  key: string;
  pluginId: string;
  appId: string;
  name: string;
  command: string;
  args: string[];
  workdir: string;
  autostart: boolean;
  /** `command` 用了 `${node}`：spawn 时要带 `ELECTRON_RUN_AS_NODE=1`。 */
  useHostNode: boolean;
}

export interface PluginAppStatus {
  key: string;
  pluginId: string;
  appId: string;
  name: string;
  command: string;
  pid: number | null;
  running: boolean;
  lastError: string | null;
}

interface RegistryDoc {
  installed?: Record<string, { path?: string; enabled?: boolean }>;
  enabled?: Record<string, boolean>;
}

/** 已被插件托管（spawn 过）的可执行文件，用于避免同一程序被起动两次。 */
const hostedExes = new Set<string>();

function exeKey(exe: string): string {
  return path.resolve(exe).toLowerCase();
}

/** 该可执行文件是否已由插件 supervisor 托管。 */
export function isPluginHostedExe(exe: string): boolean {
  return hostedExes.has(exeKey(exe));
}

/** `darwin-arm64` / `win32-x64`：产物目录、资产名和清单里都用这一种写法。 */
export function platformTag(os: string = process.platform, arch: string = process.arch): string {
  return `${os}-${arch}`;
}

/**
 * 清单里 `[[contributions.apps]].platform` 的判定。留空 = 全平台；`*` 也是全平台；
 * 其余按 `os`（`darwin`）、`os-arch`（`darwin-arm64`）逐项比，逗号/空格分隔。
 */
export function appMatchesPlatform(
  raw: string | undefined,
  os = process.platform,
  arch = process.arch,
): boolean {
  const tokens = (raw ?? "")
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== "");
  if (tokens.length === 0) return true;
  const want = platformTag(os.toLowerCase(), arch.toLowerCase());
  return tokens.some((t) => t === "*" || t === os.toLowerCase() || t === want);
}

export function expandAppTokens(text: string, pluginDir: string): string {
  return text
    .replace(/\$\{plugin\}/g, pluginDir)
    .replace(/\$\{node\}/g, process.execPath)
    .replace(/\$\{bridge\}/g, () => resolveBridgeScript())
    // 一个包带多平台产物时，同一份清单用 `${platform}` 指到各自目录，
    // 不必为每个平台生成一份清单。
    .replace(/\$\{platform\}/g, platformTag())
    .replace(/\$\{os\}/g, process.platform)
    .replace(/\$\{arch\}/g, process.arch)
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => process.env[name] ?? "");
}

/**
 * 读注册表。读不到就当作「什么都没装」——插件系统坏了不该连带影响宿主启动。
 */
function readRegistry(): RegistryDoc {
  try {
    return JSON.parse(fs.readFileSync(pluginsRegistryPath(), "utf8")) as RegistryDoc;
  } catch {
    return {};
  }
}

/**
 * 已安装插件的目录（不管启用状态）。宿主用它把「插件自带的可执行文件」当成探测锚点，
 * 比如桌宠就住在 `plugins/<id>/<ver>/bin/` 里。
 */
export function installedPluginDir(pluginId: string): string | null {
  const dir = readRegistry().installed?.[pluginId]?.path?.trim();
  return dir ? dir : null;
}

/**
 * 读取注册表里"已安装且启用"的插件，展开各自的 `apps` 贡献。
 * 读不到注册表或 manifest 损坏时跳过该插件，不影响其它插件。
 */
export function readEnabledPluginApps(log: Logger): PluginAppSpec[] {
  const doc = readRegistry();
  const out: PluginAppSpec[] = [];
  for (const [pluginId, rec] of Object.entries(doc.installed ?? {})) {
    const enabled = doc.enabled?.[pluginId] ?? rec.enabled ?? false;
    if (!enabled) continue;
    const dir = rec.path?.trim();
    if (!dir) continue;
    let apps;
    try {
      const manifest = parsePluginManifest(
        fs.readFileSync(path.join(dir, pluginManifestFileName()), "utf8"),
      );
      apps = manifest.contributions?.apps ?? [];
    } catch (e) {
      log.warn(`plugin app: manifest unreadable for ${pluginId}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const app of apps) {
      // 平台不符的条目不是错误，是最常见的情况（Windows 包在 mac 上解出来）。
      if (!appMatchesPlatform(app.platform)) continue;
      const useHostNode = app.command.includes("${node}");
      const command = expandAppTokens(app.command, dir).trim();
      if (command === "") {
        log.warn(`plugin app: ${pluginId}/${app.id} has empty command after token expansion`);
        continue;
      }
      // 绝对路径必须真存在：Release 包按平台带 `bin/`，在别的平台上解出来就没有，
      // 这种条目应该安静跳过，而不是每轮 sync 白 spawn 一次再报 ENOENT。
      if (path.isAbsolute(command) && !fs.existsSync(command)) {
        log.warn(`plugin app: ${pluginId}/${app.id} command not found: ${command}`);
        continue;
      }
      const workdir = app.workdir ? expandAppTokens(app.workdir, dir).trim() : "";
      out.push({
        key: `${pluginId}::${app.id}`,
        pluginId,
        appId: app.id,
        name: app.name?.trim() || app.id,
        command,
        args: (app.args ?? []).map((a) => expandAppTokens(a, dir)),
        workdir: workdir || path.dirname(command),
        autostart: app.autostart !== false,
        useHostNode,
      });
    }
  }
  return out;
}

export class PluginAppsSupervisor {
  private readonly children = new Map<string, ChildProcess>();
  private readonly errors = new Map<string, string>();

  constructor(private readonly log: Logger) {}

  /** 幂等：拉起未运行的、停掉已不在声明里的。 */
  sync(): void {
    const specs = readEnabledPluginApps(this.log);
    const wanted = new Map(specs.filter((s) => s.autostart).map((s) => [s.key, s]));

    for (const [key, child] of this.children) {
      if (wanted.has(key) && child.exitCode === null && !child.killed) continue;
      this.stop(key);
    }
    for (const spec of wanted.values()) {
      if (this.children.has(spec.key)) continue;
      this.start(spec);
    }
  }

  status(): PluginAppStatus[] {
    return readEnabledPluginApps(this.log).map((spec) => {
      const child = this.children.get(spec.key);
      const running = !!child && child.exitCode === null && !child.killed;
      return {
        key: spec.key,
        pluginId: spec.pluginId,
        appId: spec.appId,
        name: spec.name,
        command: spec.command,
        pid: running ? (child!.pid ?? null) : null,
        running,
        lastError: this.errors.get(spec.key) ?? null,
      };
    });
  }

  /** 停掉某个插件声明的全部程序（禁用/卸载插件时调用）。 */
  stopPlugin(pluginId: string): void {
    for (const key of [...this.children.keys()]) {
      if (key.startsWith(`${pluginId}::`)) this.stop(key);
    }
  }

  /**
   * 停掉某个插件的全部程序，并**等它们真的退出**再返回。
   *
   * 卸载要紧接着删插件目录，而这些程序是以插件目录为 `cwd` 启动的：Windows 上
   * 目录被别的进程当作工作目录时 `rmdir` 返回共享冲突（Node 报 `EPERM`）。
   * 只 `stop()` 不够——`taskkill` 是异步的，删目录时句柄往往还没释放。
   */
  async stopPluginAndWait(pluginId: string, timeoutMs = 5_000): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const key of [...this.children.keys()]) {
      if (!key.startsWith(`${pluginId}::`)) continue;
      const child = this.children.get(key);
      if (!child) continue;
      if (child.exitCode !== null || child.signalCode !== null) {
        this.children.delete(key);
        continue;
      }
      waits.push(
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.log.warn(`plugin app: ${key} did not exit within ${timeoutMs}ms`);
            resolve();
          }, timeoutMs);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          this.stop(key);
        }),
      );
    }
    await Promise.all(waits);
  }

  stopAll(): void {
    for (const key of [...this.children.keys()]) this.stop(key);
  }

  private start(spec: PluginAppSpec): void {
    if (!fs.existsSync(spec.command)) {
      this.errors.set(spec.key, `executable not found: ${spec.command}`);
      this.log.warn(`plugin app: ${spec.key} executable not found: ${spec.command}`);
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: fs.existsSync(spec.workdir) ? spec.workdir : undefined,
        stdio: "ignore",
        detached: false,
        windowsHide: false,
        env: {
          ...process.env,
          // 插件常常要发现兄弟插件的资源（桌宠读原型包的 `characters/`）。打包成 exe
          // 后 `__file__` 附近根本没有 `plugins` 目录，只能由宿主把插件根告诉子进程。
          LAJI_PLUGINS_DIR: pluginsInstallRoot(),
          ...(spec.useHostNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.errors.set(spec.key, msg);
      this.log.error(`plugin app: ${spec.key} spawn failed: ${msg}`);
      return;
    }
    this.errors.delete(spec.key);
    this.children.set(spec.key, child);
    // `${node}` 展开成的是宿主自己的 exe，不能算进"被插件托管的可执行文件"。
    if (!spec.useHostNode) hostedExes.add(exeKey(spec.command));
    this.log.info(`plugin app: ${spec.key} started (pid ${child.pid ?? "?"})`);
    child.on("error", (e) => {
      this.errors.set(spec.key, e.message);
      this.log.error(`plugin app: ${spec.key} error: ${e.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.children.get(spec.key) === child) this.children.delete(spec.key);
      if (!spec.useHostNode) hostedExes.delete(exeKey(spec.command));
      this.log.info(`plugin app: ${spec.key} exited (code ${code ?? "null"}, signal ${signal ?? "none"})`);
    });
  }

  private stop(key: string): void {
    const child = this.children.get(key);
    if (!child) return;
    this.children.delete(key);
    const pid = child.pid;
    try {
      if (process.platform === "win32" && pid) {
        // PyInstaller / Qt 程序会再 fork 子进程，按进程树杀，避免留下孤儿窗口。
        spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else {
        child.kill("SIGTERM");
      }
    } catch (e) {
      this.log.warn(`plugin app: ${key} stop failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.log.info(`plugin app: ${key} stopped (pid ${pid ?? "?"})`);
  }
}
