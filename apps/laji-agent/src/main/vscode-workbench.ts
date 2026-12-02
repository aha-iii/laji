// Launch the Laji Code OSS workbench (`vendor/vscode`, apps/laji-vscode) as an
// external editor window instead of the in-process Monaco `EditorWindowManager`.

import { spawn, spawnSync } from "node:child_process";

import { trackLajiCodePid } from "./laji-code-process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopDaemon } from "./daemon";
import { sharedEndpointFilePath } from "./daemon";
import { lajiRoot } from "./laji-paths";
import { devResourcesBinDir, effectiveDaemonPath } from "./sidecar";

export type EditorWorkbenchMode = "vscode" | "embedded";

export interface VscodeWorkbenchTarget {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** `code-script` = vendor `code.bat` / `code.sh` (dev env). `electron` = direct `.build/electron` exe. */
  launcher: "code-script" | "electron";
}

/** Canonical Laji repo root (dev sync copy falls back to `LAJI_DEV_REPO`). */
export function resolveLajiRepoRoot(appRoot: string): string | null {
  return repoRoots(appRoot)[0] ?? null;
}

function repoRoots(appRoot: string): string[] {
  const out: string[] = [];
  const envRepo = process.env.LAJI_DEV_REPO?.trim();
  if (envRepo) out.push(path.resolve(envRepo));
  out.push(path.resolve(appRoot, "..", ".."));
  const seen = new Set<string>();
  return out.filter((p) => {
    const key = path.resolve(p).replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function vscodeDirForRepo(repoRoot: string): string | null {
  const dir = path.join(repoRoot, "vendor", "vscode");
  if (!fs.existsSync(path.join(dir, "out", "main.js"))) return null;
  return dir;
}

function vscodeDirIfBuilt(dir: string): string | null {
  return fs.existsSync(path.join(dir, "out", "main.js")) ? dir : null;
}

/** Gulp minified release folder (`vendor/VSCode-win32-x64` or Inno install dir). */
function isProductionCodeDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, "resources", "app", "product.json"));
}

function readProductJson(dir: string): { nameShort?: string; applicationName?: string } | null {
  try {
    const productPath = isProductionCodeDir(dir)
      ? path.join(dir, "resources", "app", "product.json")
      : path.join(dir, "product.json");
    return JSON.parse(fs.readFileSync(productPath, "utf8")) as { nameShort?: string; applicationName?: string };
  } catch {
    return null;
  }
}

function readProductNameShort(dir: string): string {
  return readProductJson(dir)?.nameShort?.trim() || "Laji Code";
}

function readApplicationName(dir: string): string {
  return readProductJson(dir)?.applicationName?.trim() || "laji";
}

function resolveProductionCodeExe(dir: string): string | null {
  if (!isProductionCodeDir(dir)) return null;
  const nameShort = readProductNameShort(dir);
  const candidates =
    process.platform === "win32"
      ? [`${nameShort}.exe`, "Laji Code.exe", "Code.exe", "Code - OSS.exe"]
      : [nameShort.toLowerCase(), "code", "code-oss"];
  for (const name of candidates) {
    const exe = path.join(dir, name);
    if (fs.existsSync(exe)) return exe;
  }
  if (process.platform !== "win32") return null;
  try {
    const skip = /uninstall|update|setup|helper|elevate/i;
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().endsWith(".exe")) continue;
      if (skip.test(name)) continue;
      return path.join(dir, name);
    }
  } catch {
    /* unreadable install dir */
  }
  return null;
}

function productionCliJsPath(dir: string): string | null {
  const cli = path.join(dir, "resources", "app", "out", "cli.js");
  return fs.existsSync(cli) ? cli : null;
}

/** Production launch env — same as bin/laji.cmd without spawning cmd.exe (paths may contain spaces). */
function productionCodeLaunchEnv(): NodeJS.ProcessEnv {
  return {
    ...codeScriptLaunchEnv(),
    ELECTRON_RUN_AS_NODE: "1",
    VSCODE_DEV: "",
  };
}

function directProductionTarget(dir: string): VscodeWorkbenchTarget | null {
  if (!isProductionCodeDir(dir)) return null;
  const exe = resolveProductionCodeExe(dir);
  const cliJs = productionCliJsPath(dir);
  // Prefer direct exe + cli.js (no cmd.exe — breaks on "Laji Agent" / "Laji Code" paths).
  if (exe && cliJs) {
    return {
      command: exe,
      args: [cliJs],
      cwd: dir,
      env: productionCodeLaunchEnv(),
      launcher: "electron",
    };
  }
  // Never launch production builds via bin/*.cmd on Windows: those scripts run the
  // GUI exe synchronously and leave a visible cmd.exe window for the whole session.
  if (!exe || !cliJs) return null;
  return {
    command: exe,
    args: [],
    cwd: dir,
    launcher: "electron",
  };
}

/** Search order: Agent app resources (dev + packaged) → Electron resources → user install. */
function collectCodeInstallCandidates(appRoot?: string): string[] {
  const candidates: string[] = [];
  const root = appRoot?.trim();
  if (root) {
    candidates.push(path.join(root, "resources", "laji-code"));
    candidates.push(path.join(root, "resources", "laji-vscode"));
  }
  const resources = process.resourcesPath?.trim();
  if (resources) {
    candidates.push(path.join(resources, "laji-code"));
    candidates.push(path.join(resources, "laji-vscode"));
  }
  if (process.execPath) {
    candidates.push(path.join(path.dirname(process.execPath), "resources", "laji-code"));
  }
  const local = process.env.LOCALAPPDATA?.trim();
  if (local) {
    candidates.push(path.join(local, "Laji", "laji-vscode"));
    candidates.push(path.join(local, "Programs", "LajiAgent"));
    candidates.push(path.join(local, "Programs", "Laji Code"));
    candidates.push(path.join(local, "Programs", "Laji Agent"));
    candidates.push(path.join(local, "Programs", "Laji"));
  }
  const pf = process.env.ProgramFiles?.trim();
  if (pf) candidates.push(path.join(pf, "Laji Code"));
  const pf86 = process.env["ProgramFiles(x86)"]?.trim();
  if (pf86) candidates.push(path.join(pf86, "Laji Code"));
  return candidates;
}

function resolveCodeInstallDir(appRoot?: string): string | null {
  for (const dir of collectCodeInstallCandidates(appRoot)) {
    if (vscodeDirIfBuilt(dir) || isProductionCodeDir(dir)) return dir;
  }
  return null;
}

/** Packaged / side-deployed Laji Code (dev tree or minified folder). */
export function resolvePackagedVscodeDir(appRoot?: string): string | null {
  return resolveCodeInstallDir(appRoot);
}

/** Human-readable hint when Laji Code cannot be located (install / bundle diagnostics). */
export function describeMissingCodeInstall(appRoot?: string): string {
  const checked = collectCodeInstallCandidates(appRoot).filter((p) => p.trim() !== "");
  const lines = checked.map((p) => `  - ${p}`);
  return [
    "未找到 Laji Code 安装目录。",
    "请安装「Laji Agent Setup」安装包（自带 Laji Code），或单独安装 Laji Code。",
    "已检查路径：",
    ...lines,
  ].join("\n");
}

/** True when Agent can launch the external Laji Code workbench (dev tree or packaged bundle). */
export function isVscodeWorkbenchAvailable(appRoot: string, packaged: boolean): boolean {
  if (resolvePackagedVscodeDir(appRoot)) return true;
  if (!packaged && resolveVscodeWorkbenchTarget(appRoot)) return true;
  return false;
}

function resolveElectronExe(vscodeDir: string): string | null {
  const electronDir = path.join(vscodeDir, ".build", "electron");
  const nameShort = readProductNameShort(vscodeDir);
  let applicationName = "code";
  try {
    const product = JSON.parse(fs.readFileSync(path.join(vscodeDir, "product.json"), "utf8")) as {
      applicationName?: string;
    };
    if (product.applicationName?.trim()) applicationName = product.applicationName.trim();
  } catch {
    /* use default */
  }
  const winCandidates =
    process.platform === "win32"
      ? [`${nameShort}.exe`, "Cortex.exe", "Code - OSS.exe", "Code.exe", `${applicationName}.exe`]
      : [nameShort.toLowerCase(), applicationName, "cortex", "code-oss", "code"];
  for (const name of winCandidates) {
    const exe = path.join(electronDir, name);
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

/** product.json nameShort vs Cortex.exe rebrand drift — hardlink so code.bat / direct launch agree. */
function ensureElectronExeAlias(vscodeDir: string): string | null {
  const electronDir = path.join(vscodeDir, ".build", "electron");
  const nameShort = readProductNameShort(vscodeDir);
  const expected =
    process.platform === "win32" ? path.join(electronDir, `${nameShort}.exe`) : path.join(electronDir, nameShort.toLowerCase());
  if (fs.existsSync(expected)) return expected;
  const fallback = resolveElectronExe(vscodeDir);
  if (!fallback) return null;
  if (process.platform !== "win32") return fallback;
  try {
    fs.linkSync(fallback, expected);
    return expected;
  } catch {
    return fallback;
  }
}

function windowsPowerShellExe(): string {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function windowsCmdExe(): string {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(systemRoot, "System32", "cmd.exe");
}

/** Quote one arg for `cmd.exe /s /c "…"` (paths like `Laji Agent\…` must not split on spaces). */
function quoteCmdToken(value: string): string {
  if (!/[\s"]/u.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function windowsCmdScriptLine(scriptPath: string, args: readonly string[]): string {
  return [scriptPath, ...args].map(quoteCmdToken).join(" ");
}

function directElectronTarget(vscodeDir: string): VscodeWorkbenchTarget | null {
  const electronExe = ensureElectronExeAlias(vscodeDir);
  if (!electronExe) return null;
  return {
    command: electronExe,
    args: [".", "--disable-extension=vscode.vscode-api-tests"],
    cwd: vscodeDir,
    env: electronDirectLaunchEnv(),
    launcher: "electron",
  };
}

/** Env for `code.bat` / `code.sh` — must not clear `VSCODE_DEV` (dev workbench needs it). */
function codeScriptLaunchEnv(): NodeJS.ProcessEnv {
  return {
    NERVE_DESKTOP_WORKBENCH: "1",
    // Repeat opens from Agent skip compile/preLaunch; first launch still runs via start-laji.
    VSCODE_SKIP_PRELAUNCH: "1",
  };
}

/** Direct electron exe fallback (non-Windows script path). Mirrors `code.bat` dev flags. */
function electronDirectLaunchEnv(): NodeJS.ProcessEnv {
  return {
    NERVE_DESKTOP_WORKBENCH: "1",
    VSCODE_SKIP_PRELAUNCH: "1",
    NODE_ENV: "development",
    VSCODE_DEV: "1",
    VSCODE_CLI: "1",
  };
}

/** Windows dev Electron often needs software rendering (see electron-launch.mjs). */
function chromiumGpuFlags(): string[] {
  if (process.platform === "win32" && process.env.NERVE_ELECTRON_GPU !== "1") {
    return ["--disable-gpu"];
  }
  return [];
}

/** Electron 子进程常缺少 System32，导致 code.bat 内 findstr/cmd 失败。 */
function windowsSpawnEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (process.platform !== "win32") return env;
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const prepend = [
    path.join(systemRoot, "System32"),
    systemRoot,
    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
    path.join(systemRoot, "System32", "Wbem"),
  ];
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "Path";
  const parts = (env[pathKey] ?? "").split(";").filter(Boolean);
  env[pathKey] = [...prepend, ...parts].filter((v, i, a) => a.indexOf(v) === i).join(";");
  env.ComSpec ??= path.join(systemRoot, "System32", "cmd.exe");
  return env;
}

function resolveTargetForInstallDir(dir: string): VscodeWorkbenchTarget | null {
  if (isProductionCodeDir(dir)) return directProductionTarget(dir);
  return directElectronTarget(dir);
}

/** Resolve a launcher for packaged installs or dev `vendor/vscode`. */
export function resolveVscodeWorkbenchTarget(appRoot: string): VscodeWorkbenchTarget | null {
  const packagedDir = resolvePackagedVscodeDir(appRoot);
  if (packagedDir) {
    const target = resolveTargetForInstallDir(packagedDir);
    if (target) return target;
  }
  for (const repo of repoRoots(appRoot)) {
    const vscodeDir = vscodeDirForRepo(repo);
    if (!vscodeDir) continue;

    const direct = directElectronTarget(vscodeDir);
    if (direct) return direct;

    if (process.platform !== "win32") {
      const codeSh = path.join(vscodeDir, "scripts", "code.sh");
      if (fs.existsSync(codeSh)) {
        return {
          command: codeSh,
          args: [],
          cwd: vscodeDir,
          env: codeScriptLaunchEnv(),
          launcher: "code-script",
        };
      }
    }
  }
  return null;
}

export function resolveEditorWorkbenchMode(
  setting: EditorWorkbenchMode | undefined,
): EditorWorkbenchMode {
  const env = process.env.NERVE_EDITOR_WORKBENCH?.trim().toLowerCase();
  if (env === "vscode" || env === "laji-vscode" || env === "cortex") return "vscode";
  if (env === "embedded" || env === "monaco" || env === "laji-editor") return "vscode";
  const mode = setting ?? "vscode";
  return mode === "embedded" ? "vscode" : mode;
}

function buildLaunchArgs(
  workspacePath: string,
  file?: { relPath: string; line?: number },
  opts?: { newWindow?: boolean },
): string[] {
  const windowFlag = opts?.newWindow ? ["--new-window"] : ["--reuse-window"];
  if (file) {
    const abs = path.resolve(workspacePath, file.relPath);
    const goto = file.line != null && file.line > 0 ? `${abs}:${file.line}` : abs;
    return [...windowFlag, "-g", goto, workspacePath];
  }
  return [...windowFlag, workspacePath];
}

/**
 * Env vars for the Laji VS Code extension so it shares the same daemon endpoint
 * and sidecar binary as this Desktop app (workspace folders alone are not enough).
 */
export function buildVscodeDaemonLaunchEnv(opts: {
  daemon: DesktopDaemon;
  appRoot: string;
  configuredDaemonPath: string;
  resourcesBinDir?: string | null;
  preferDaemonBinary?: boolean;
  env?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const env = opts.env ?? process.env;
  const out: Record<string, string> = {};
  const agentRoot = lajiRoot(env);
  out.LAJI_DATA_DIR = agentRoot;
  out.LAJI_CONFIG_DIR = agentRoot;
  // Point Code at the *stable published* endpoint, not the private per-pid file:
  // Desktop republishes it on every (re)connect, so Code re-reads the live daemon
  // after a restart instead of holding a dead address from the previous pid.
  // Publish once here too, so the file exists even if Code probes before the
  // daemon's first connect event has fired.
  // (No XDG_RUNTIME_DIR is injected: the private runtime dir is Desktop's alone,
  // and leaking it would make Code re-resolve into that private directory.)
  opts.daemon.publishSharedEndpoint();
  out.LAJI_ENDPOINT_FILE = sharedEndpointFilePath(env);
  const binDir = opts.resourcesBinDir ?? devResourcesBinDir(opts.appRoot);
  const daemonPath = effectiveDaemonPath({
    resourcesBinDir: binDir,
    configuredPath: opts.configuredDaemonPath,
    devReleaseDirs: [],
    preferDaemonBinary: opts.preferDaemonBinary ?? true,
    platform: process.platform,
  });
  if (daemonPath) out.LAJI_DAEMON_PATH = daemonPath;
  if (binDir) out.LAJI_SIDECAR_BIN = binDir;
  const devRepo = env.LAJI_DEV_REPO?.trim();
  if (devRepo) out.LAJI_DEV_REPO = devRepo;
  // Agent owns daemon lifecycle; Code extension must probe/reconnect only.
  out.LAJI_SKIP_DAEMON_AUTOSTART = "1";
  return out;
}

/** Coalesce rapid Agent → Code launches (sidebar double-clicks, stale "open" state). */
const launchInflight = new Map<string, Promise<void>>();

function launchInflightKey(workspacePath: string, newWindow: boolean): string {
  return `${path.resolve(workspacePath).replace(/\\/g, "/").toLowerCase()}\0${newWindow ? "1" : "0"}`;
}

let ensureBuiltinDone = false;

/** Junction + product merge for `extensions/laji` before the first Agent-triggered launch. */
export function ensureVscodeBuiltinExtension(repoRoot: string, log: Logger): void {
  if (ensureBuiltinDone) return;
  ensureBuiltinDone = true;
  const script = path.join(repoRoot, "scripts", "vscode", "ensure-builtin-extension.ps1");
  if (!fs.existsSync(script)) {
    log.warn(`vscode ensure script missing: ${script}`);
    return;
  }
  const res = spawnSync(
    windowsPowerShellExe(),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    { cwd: repoRoot, stdio: "pipe", windowsHide: true, timeout: 120_000, env: windowsSpawnEnv() },
  );
  if (res.status !== 0) {
    const detail =
      res.stderr?.toString("utf8").trim() || res.stdout?.toString("utf8").trim() || `exit ${String(res.status)}`;
    log.warn(`ensure-builtin-extension failed: ${detail}`);
    return;
  }
  log.info("vscode built-in extension ready");
}

function launchViaWindowsDevScript(
  repoRoot: string,
  workspacePath: string,
  file: { relPath: string; line?: number } | undefined,
  log: Logger,
  extraEnv?: Record<string, string>,
  opts?: { newWindow?: boolean },
): Promise<void> {
  const script = path.join(repoRoot, "scripts", "vscode", "dev-windows.ps1");
  if (!fs.existsSync(script)) {
    return Promise.reject(new Error(`missing ${script}`));
  }
  const codeArgs = buildLaunchArgs(workspacePath, file, opts);
  const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...codeArgs];
  const debug = process.env.NERVE_VSCODE_DEBUG === "1";
  const spawnOpts = {
    cwd: repoRoot,
    detached: true,
    stdio: debug ? ("inherit" as const) : ("ignore" as const),
    windowsHide: !debug,
    env: windowsSpawnEnv({
      ...codeScriptLaunchEnv(),
      ...extraEnv,
    }),
  };

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(windowsPowerShellExe(), psArgs, { ...spawnOpts, shell: false });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    child.once("error", (err) => {
      log.error(`vscode dev-windows.ps1 spawn failed: ${err.message}`);
      reject(err);
    });
    child.once("spawn", () => {
      child.unref();
      log.info(`vscode workbench via dev-windows.ps1 ${codeArgs.join(" ")}`);
      resolve();
    });
  });
}

/**
 * Agent sidebar / palette entry — on Windows dev uses the same `dev-windows.ps1` path as
 * `npm run start:laji` (PATH, extension junction, product merge).
 */
export function launchAgentVscodeWorkbench(
  appRoot: string,
  packaged: boolean,
  workspacePath: string,
  file: { relPath: string; line?: number } | undefined,
  log: Logger,
  extraEnv?: Record<string, string>,
  opts?: { newWindow?: boolean },
): Promise<void> {
  const repoRoot = resolveLajiRepoRoot(appRoot);
  const launchEnv: Record<string, string> = {
    ...(extraEnv ?? {}),
    ...(repoRoot ? { LAJI_DEV_REPO: repoRoot } : {}),
  };

  if (!packaged && repoRoot) {
    const vscodeDir = vscodeDirForRepo(repoRoot);
    if (vscodeDir) {
      // Same path as scripts/vscode/dev-windows.ps1 (direct Electron), without PowerShell
      // — Electron host PATH often lacks powershell.exe / findstr for code.bat.
      const target = directElectronTarget(vscodeDir);
      if (target) {
        return launchVscodeWorkbench(target, workspacePath, file, log, launchEnv, opts);
      }
    }
    ensureVscodeBuiltinExtension(repoRoot, log);
  }

  if (packaged) {
    delete launchEnv.LAJI_DEV_REPO;
  }

  const target = resolveVscodeWorkbenchTarget(appRoot);
  if (!target) {
    return Promise.reject(
      new Error(
        packaged
          ? describeMissingCodeInstall(appRoot)
          : "laji-vscode not built (vendor/vscode/out/main.js missing; run npm run build:win after npm run vscode:dist)",
      ),
    );
  }
  return launchVscodeWorkbench(target, workspacePath, file, log, launchEnv, opts);
}

/** Start Laji workbench detached; VS Code handles single-instance reuse. */
export function launchVscodeWorkbench(
  target: VscodeWorkbenchTarget,
  workspacePath: string,
  file: { relPath: string; line?: number } | undefined,
  log: Logger,
  extraEnv?: Record<string, string>,
  opts?: { newWindow?: boolean },
): Promise<void> {
  const newWindow = opts?.newWindow ?? false;
  const inflightKey = launchInflightKey(workspacePath, newWindow);
  const pending = launchInflight.get(inflightKey);
  if (pending) return pending;

  const work = launchVscodeWorkbenchOnce(target, workspacePath, file, log, extraEnv, opts);
  launchInflight.set(inflightKey, work);
  return work.finally(() => {
    launchInflight.delete(inflightKey);
  });
}

function launchVscodeWorkbenchOnce(
  target: VscodeWorkbenchTarget,
  workspacePath: string,
  file: { relPath: string; line?: number } | undefined,
  log: Logger,
  extraEnv?: Record<string, string>,
  opts?: { newWindow?: boolean },
): Promise<void> {
  const args = [...target.args, ...chromiumGpuFlags(), ...buildLaunchArgs(workspacePath, file, opts)];
  const debug = process.env.NERVE_VSCODE_DEBUG === "1";
  const spawnOpts = {
    cwd: target.cwd,
    detached: true,
    stdio: debug ? ("inherit" as const) : ("ignore" as const),
    windowsHide: !debug,
    env: windowsSpawnEnv({
      ...target.env,
      ...extraEnv,
    }),
  };

  return new Promise((resolve, reject) => {
    let child;
    try {
      const winScript =
        process.platform === "win32" &&
        (target.command.toLowerCase().endsWith(".bat") || target.command.toLowerCase().endsWith(".cmd"));
      if (winScript) {
        const cmdLine = windowsCmdScriptLine(target.command, args);
        child = spawn(windowsCmdExe(), ["/d", "/s", "/c", cmdLine], { ...spawnOpts, shell: false });
      } else {
        child = spawn(target.command, args, { ...spawnOpts, shell: false });
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    child.once("error", (err) => {
      log.error(`vscode workbench spawn failed: ${err.message}`);
      reject(err);
    });
    child.once("spawn", () => {
      trackLajiCodePid(child.pid);
      child.unref();
      log.info(
        `vscode workbench: ${target.command} ${args.join(" ")} (cwd=${target.cwd}) pid=${child.pid ?? "?"}`,
      );
      resolve();
    });
  });
}
