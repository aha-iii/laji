// Electron main entry: wires state → secrets → daemon → session → window → IPC.
// Single instance; on quit the daemon is stopped only if this app started it.
// Deep links (`laji://open?workspace=…`) arrive as argv (first or second
// instance) or `open-url` (macOS) and switch the window to that workspace.

import { Notification, app, dialog, nativeImage, nativeTheme, protocol, safeStorage, screen, shell } from "electron";
import type { BrowserWindow } from "electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { platform } from "node:process";

import { DaemonClient } from "@laji/client-core/daemon/client";
import { envKeyOf, prependPathValue } from "@laji/client-core/daemon/env";
import { describeError } from "@laji/client-core/daemon/errors";
import { subagentRuntimeBudget } from "../shared/runtime-config";
import { writeContextBudget, writeMemoryInduction, writeRuntimeBudget } from "./runtime-config-file";
import {
  classifyEngineError,
  engineErrorI18nKey,
} from "@laji/client-core/daemon/engine-user-error";

import {
  resolveElectronAppArgvPath,
  resolveWindowsBrandedExecutable,
} from "@laji/bridge-client/electron-app-path";

import type { DeepLink } from "../shared/deep-link";
import { DEEP_LINK_SCHEME, deepLinkFromArgv, parseDeepLink } from "../shared/deep-link";
import type { AppInfo, PlatformName } from "../shared/desktop-messages";
import { toModelSettings, resolveTheme, type Locale } from "../shared/settings";
import { publishDesktopThemeSync, watchDesktopThemeSync } from "./publish-desktop-theme";
import { publishDesktopUiPrefs } from "./publish-desktop-ui-prefs";
import { publishSharedSettings, watchSharedSettings } from "./publish-shared-settings";
import { loadPublishedUserModels, publishDesktopUserModels, watchDesktopUserModels } from "./publish-desktop-user-models";
import {
  publishDesktopToolDefaults,
  sessionPatchFromComposerState,
  watchCodeToolDefaults,
} from "./publish-tool-defaults";
import { apiKeyEnvNamesForPreset } from "../shared/providers";
import { entryAccountId, modelApiKeyEnv } from "../shared/user-models";
import { WORKBENCH_DIR_NAME } from "../shared/state";
import { SCHEDULED_JOBS_FILE_NAME, PET_SPACE_DIR_NAME } from "../shared/user-data-layout";
import { ensureDevAgentDataDir } from "./ensure-dev-agent-data-dir";
import { ensureLajiDevRepoEnv } from "./ensure-laji-dev-repo";
import { DesktopDaemon, PACKAGED_WINDOWS_START_TIMEOUT_MS } from "./daemon";
import { WorkspaceFiles } from "./files";
import { IpcHub } from "./ipc";
import { createLogger } from "./log";
import { startOAuthNotifyServer, type OAuthNotifyServer } from "./oauth-notify";
import { startWebBridgeServer, type WebBridgeServer } from "./web-bridge-server";
import { startHostDebugServer, type HostDebugServer } from "./host-debug-server";
import { HOST_DEBUG_PROBE_SOURCE, type HostDebugInputEvent } from "../shared/host-debug";
import { McpConfigFile, daemonConfigPath } from "./mcp-config-file";
import { ModelConfigFile } from "./model-config-file";
import { readAllStudioModels } from "./studio-models-file";
import { SecurityConfigFile } from "./security-config-file";
import { McpCustomStore, mcpCustomStorePath } from "./mcp-custom-store";
import { watchMcpCustomStore } from "./mcp-custom-watcher";
import { applyDaemonConfigReloadSafe } from "./daemon-config-reload";
import { SkillsStore } from "./skills-store";
import { PluginStore, shouldPlayStartupIntro } from "./plugin-store";
import { PLUGIN_SCHEME_REGISTRATION, handlePluginProtocol } from "./plugin-protocol";
import { STUDIO_MEDIA_SCHEME_REGISTRATION, handleStudioMediaProtocol } from "./studio-media-protocol";
import { ExpertsStore } from "./experts-store";
import { installMenu } from "./menu";
import type { MenuLabels } from "./menu";
import { cliCredentials, syncCliCredentials } from "./cli-credentials";
import { SecretStore, buildDaemonSpawnEnv, devLocalApiKeyCandidates, hydrateUserApiKeyEnv, loadDevLocalApiKeys } from "./secrets";
import { installBlockedProgramGuard, setSpawnGuardReporter } from "./no-spawn";
import { mainT } from "./i18n";
import { DesktopSessionController } from "./session";
import type { SessionHost, SessionSettings } from "./session";
import { resolveHostLibrary } from "./in-process-host";
import { devReleaseDirs, devResourcesBinDir } from "./sidecar";
import { StateStore } from "./state-store";
import { syncPackSkinRegistry } from "./skin-packs";
import { userSettingsPath } from "./user-data-paths";
import { TerminalManager } from "./terminal";
import { TrayController } from "./tray";
import type { TrayLabels } from "./tray";
import { createElectronRangeFetch } from "./update-download";
import { UpdaterService } from "./updater";
import { AnnouncementService } from "./announcements";
import { UsageStore } from "./usage-store";
import { reconcileScheduledJobFires } from "./scheduled-jobs-reconcile";
import { runScheduledJobFire } from "./scheduled-job-runner";
import { ScheduledJobTicker } from "./scheduled-job-ticker";
import { ScheduledJobsStore } from "./scheduled-jobs-store";
import { EditorWindowManager } from "./editor-windows";
import { createZaomengController } from "./zaomeng-window";
import { createMainWindow, installContentSecurityPolicy, applyTitleBarOverlay } from "./window";
import { maybeAutoSeedWorkbenchDemo } from "./workbench-demo-seed";
import { TimelineCacheStore } from "./timeline/timeline-cache";
import { installEngineWatchdog } from "@laji/client-core/daemon/engine-watchdog";
import { ensureDaemonProfilesFresh } from "./ensure-daemon-profiles";
import { sweepOrphanEngines } from "./engine-sweep";
import { isLajiCodeProcessRunning } from "./laji-code-process";
import {
  applyBundledDefaultSettings,
  bundledInternalTestKeys,
  bundledInternalTestKeysPath,
  ensureDaemonConfig,
  mergeBundledConfigFile,
} from "./ensure-bundled-internal-config";
import { ensureBundledLajiData } from "./ensure-bundled-laji-data";
import { ensureBundledSkins } from "./ensure-bundled-skins";
import { createSplashController, type SplashController } from "./splash-window";
import { createIntroController, type IntroController } from "./intro-window";
import { createPetWindowController, type PetWindowController } from "./pet-window";
import { createApprovalToastController, type ApprovalToastController } from "./approval-toast-window";
import { createDshPetBridge, findDshPetExe, type DshPetBridge } from "./pet-dsh";
import { parseOpenIntent } from "./open-intent";
import { installedPluginDir, PluginAppsSupervisor } from "./plugin-apps";
import { createSnipController, type SnipController } from "./screenshot";
import { developerFeaturesEnabled, isPackagedInstall } from "./runtime-mode";
import { shouldUseStartupGate } from "./startup-gate";

/** `apps/desktop` in development, the asar root when packaged (dist/ sits next to package.json in both). */
const APP_ROOT = path.resolve(__dirname, "..", "..");
const DIST_DIR = path.join(APP_ROOT, "dist");
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL ?? null;

/**
 * 启动动画窗口的界面语言。
 *
 * 动画要赶在 `StateStore` 之前开窗（否则会被内置包复制等重活挡在后面），那时只能
 * 直接读 `settings.json`；读不到或非法就回落 zh-CN，和 `normalizeSettings` 一致。
 */
function readStartupLocale(userDataDir: string): Locale {
  try {
    const doc = JSON.parse(fs.readFileSync(userSettingsPath(userDataDir), "utf8")) as Record<
      string,
      unknown
    >;
    const settings = (doc.settings ?? doc) as Record<string, unknown>;
    return settings.locale === "en" ? "en" : "zh-CN";
  } catch {
    return "zh-CN";
  }
}

/** Native menu / tray labels per UI locale (the renderer catalogue is not reachable from the main process). */
const NATIVE_LABELS: Record<Locale, MenuLabels & TrayLabels> = {
  "zh-CN": {
    file: "文件",
    newTask: "新建任务",
    palette: "命令面板…",
    findInPage: "查找",
    openEditorWindow: "打开 Editor 窗口",
    openAgentWindow: "打开 Agent 窗口",
    usage: "用量",
    mcp: "MCP 服务器",
    wizard: "重新运行设置向导",
    settings: "设置",
    quit: "退出",
    view: "视图",
    toggleSidebar: "会话导航",
    toggleFloatToolRail: "悬浮工具",
    togglePanel: "切换面板",
    developer: "开发者",
    reloadUi: "重新加载界面",
    forceReloadUi: "强制重新加载",
    toggleDevTools: "开发者工具",
    help: "帮助",
    openLogs: "打开日志目录",
    screenshot: "截图",
    show: "显示窗口",
  },
  en: {
    file: "File",
    newTask: "New Task",
    palette: "Command Palette…",
    findInPage: "Find",
    openEditorWindow: "Open Editor Window",
    openAgentWindow: "Open Agent Window",
    usage: "Usage",
    mcp: "MCP Servers",
    wizard: "Run Setup Wizard Again",
    settings: "Settings",
    quit: "Quit",
    view: "View",
    toggleSidebar: "Session Navigation",
    toggleFloatToolRail: "Floating Tools",
    togglePanel: "Toggle Panel",
    developer: "Developer",
    reloadUi: "Reload UI",
    forceReloadUi: "Force Reload",
    toggleDevTools: "Developer Tools",
    help: "Help",
    openLogs: "Open Logs Folder",
    screenshot: "Screenshot",
    show: "Show Window",
  },
};

// 黑名单闸门必须赶在**任何**子进程之前装上：宿主侧的阻断会连父进程树一起杀，
// 逐点 if 挡不住（见 no-spawn.ts 注释）。
installBlockedProgramGuard();

// Shell branding: tray, notifications, jump list, and some task-manager columns.
// Windows process **name** comes from the exe (Laji.exe); see electron-launch.mjs.
app.setName("Laji");
if (platform === "win32") {
  app.setAppUserModelId("com.nerve.laji.agent");
}

/**
 * 2.2.2 起产品名去掉 "Agent"，默认 userData 也从 `…/Laji Agent` 变成 `…/Laji`。
 * 老用户升级时新目录往往还不存在，若直接用它，设置、会话、皮肤、本地密钥全部读不到，
 * 看上去就像「数据没了」。所以旧目录在、新目录还没建时，把 userData 指回旧目录：
 * 文件一个不动，路径继续沿用；只有全新安装的用户才落到 `Laji`。
 */
const legacyUserDataDir = path.join(app.getPath("appData"), "Laji Agent");
if (
  !process.env.LAJI_USER_DATA?.trim() &&
  app.getPath("userData") !== legacyUserDataDir &&
  !fs.existsSync(app.getPath("userData")) &&
  fs.existsSync(legacyUserDataDir)
) {
  app.setPath("userData", legacyUserDataDir);
}

/**
 * 隔离测试实例：`LAJI_USER_DATA` 指向独立目录时，userData、单实例锁、settings/config
 * 都跟着走，第二个客户端可以和日常实例并存而不互相覆盖。
 */
const userDataOverride = process.env.LAJI_USER_DATA?.trim();
if (userDataOverride) {
  app.setPath("userData", userDataOverride);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Packaged Windows builds: same blank-window workaround as dev (see electron-launch.mjs).
  if (platform === "win32" && process.env.NERVE_ELECTRON_GPU !== "1") {
    // 2026-10-29: this box kept losing the GPU (and even the network-service) subprocess with
    // `GPU process exited unexpectedly: exit_code=-1`, taking the whole app down. The plain
    // disable-gpu switch still spins up a software GPU process that could crash; this cuts the
    // GPU pipeline off entirely. NERVE_ELECTRON_GPU=1 opts back into hardware acceleration.
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch("disable-gpu");
  }
  // Dev-only CDP: set LAJI_DEV_CDP_PORT to inspect the running renderer (DOM 断言 / UI 取证)。
  if (process.env.LAJI_DEV_CDP_PORT) {
    app.commandLine.appendSwitch("remote-debugging-port", process.env.LAJI_DEV_CDP_PORT);
  }
  void main();
}

/**
 * 让引擎把插件桥提供的 MCP server 连上。
 *
 * 引擎启动只登记 `[[mcp.servers]]`（握手留给用户在 MCP 页手动触发），而桥接插件的
 * 工具全靠这条 MCP —— 不主动连一次，重启后「已安装」的插件在工具箱里就是空的。
 * 失败只记日志：桥起不来不该挡住启动。
 */
async function connectPluginBridges(
  plugins: PluginStore,
  daemon: DesktopDaemon,
  log: { info(m: string): void; warn(m: string): void },
): Promise<void> {
  let names: string[];
  try {
    names = plugins.bridgeMcpServers();
  } catch (e) {
    log.warn(`plugin bridge: cannot read registry (${describeError(e)})`);
    return;
  }
  log.info(`plugin bridge: ${names.length} server(s) to connect${names.length > 0 ? ` (${names.join(", ")})` : ""}`);
  if (names.length === 0) return;
  try {
    const client = await daemon.ensureClient();
    for (const name of names) {
      try {
        const res = await client.reloadMcpServer(name, { authorize: false });
        const added = res.tools_added ?? [];
        log.info(`plugin bridge ${name}: connected, +${added.length} tool(s)${added.length > 0 ? ` (${added.join(", ")})` : ""}`);
      } catch (e) {
        log.warn(`plugin bridge ${name}: connect failed (${describeError(e)})`);
      }
    }
  } catch (e) {
    log.warn(`plugin bridge: engine not reachable (${describeError(e)})`);
  }
}

/** `invoke` channel name for the probe counters; never throws on malformed payloads. */
function ipcMethod(raw: unknown): string {
  if (raw !== null && typeof raw === "object" && "method" in raw) {
    const m = (raw as { method?: unknown }).method;
    if (typeof m === "string" && m.trim() !== "") return m;
  }
  return "(unknown)";
}

/** Synthesize real input into the renderer so the agent can replay user gestures. */
function sendHostDebugInput(w: BrowserWindow, event: HostDebugInputEvent): void {
  const wc = w.webContents;
  if (event.kind === "key") {
    wc.sendInputEvent({
      type: event.type ?? "keyDown",
      keyCode: event.key,
      modifiers: event.modifiers ?? [],
    });
    return;
  }
  const button = event.button ?? "left";
  if (event.drag) {
    const { to_x: toX, to_y: toY } = event.drag;
    const steps = Math.max(1, Math.min(event.drag.steps ?? 12, 200));
    wc.sendInputEvent({ type: "mouseDown", x: event.x, y: event.y, button, clickCount: 1 });
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      wc.sendInputEvent({
        type: "mouseMove",
        x: Math.round(event.x + (toX - event.x) * t),
        y: Math.round(event.y + (toY - event.y) * t),
        button,
      });
    }
    wc.sendInputEvent({ type: "mouseUp", x: toX, y: toY, button, clickCount: 1 });
    return;
  }
  wc.sendInputEvent({ type: "mouseDown", x: event.x, y: event.y, button, clickCount: 1 });
  wc.sendInputEvent({ type: "mouseUp", x: event.x, y: event.y, button, clickCount: 1 });
}

async function main(): Promise<void> {
  // Custom scheme privileges must be declared before the app is ready.
  // One call only: a second registerSchemesAsPrivileged() replaces the first
  // list instead of appending to it, which silently takes supportFetchAPI away
  // from whichever scheme was registered earlier (measured on Electron macOS:
  // the first scheme's fetch() fails while the second one works).
  protocol.registerSchemesAsPrivileged([PLUGIN_SCHEME_REGISTRATION, STUDIO_MEDIA_SCHEME_REGISTRATION]);
  // A deep link on the first launch is handled once the window exists.
  let pendingLink: DeepLink | null = deepLinkFromArgv(process.argv);
  if (pendingLink?.action === "oauth") pendingLink = null;
  let dispatchDeepLink: ((link: DeepLink) => void) | null = null;
  let pendingOAuthNotify: Extract<DeepLink, { action: "oauth" }> | null = null;
  let oauthNotifyServer: OAuthNotifyServer | null = null;
  let webBridge: WebBridgeServer | null = null;
  let hostDebug: HostDebugServer | null = null;
  /** 唤起时重播启动动画；就绪后才有值（`open-url` / `second-instance` 共用）。 */
  let replayIntro: (() => void) | null = null;
  // `invoke` call counters for `builtin:app_probe`; the renderer cannot observe its own IPC.
  const ipcCounts = new Map<string, number>();
  app.on("open-url", (event, url) => {
    event.preventDefault();
    const link = parseDeepLink(url);
    if (!link) return;
    if (link.action !== "oauth") {
      pendingLink = link;
      replayIntro?.();
    }
    dispatchDeepLink?.(link);
  });
  let openLink: ((link: Extract<DeepLink, { action: "open" | "focus" }>) => void) | null = null;
  // The plugin registry is created after the protocol handler is installed, so the
  // handler resolves install directories lazily through this slot.
  let pluginStoreRef: PluginStore | null = null;

  await app.whenReady();
  hydrateUserApiKeyEnv(process.env);
  const userData = app.getPath("userData");
  const log = createLogger(path.join(userData, "logs"));
  // 闸门状态要落进 main.log：Windows 上 Electron 没有控制台，console 输出等于丢掉。
  setSpawnGuardReporter((level, message) => log[level](message));

  // Startup intro（全屏视频）必须在这里开窗：下面从内置数据播种到插件整包复制全是
  // 同步重活，实测桌宠包 2.77 GB 的复制能把首帧推到 20 s 之后。
  // Startup intro: the plugin registry decides whether it plays —
  // `com.nerve.dsh-intro-video` installed and enabled, which the user does in the market.
  // It is no longer pre-installed: nothing installed means nothing plays;
  // `LAJI_SKIP_INTRO=1` still overrides everything.
  // 判定只读 3 KB 注册表、locale 只读 settings.json，都不需要 StateStore，所以排这里安全。
  // Renamed dev Electron also reports isPackaged. Probe both roots and verify
  // decoding before sharing the selected file with BrowserWindow and Tray.
  const iconNames = platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png"];
  const iconPath = [process.resourcesPath, path.join(APP_ROOT, "build")]
    .flatMap((dir) => iconNames.map((name) => path.join(dir, name)))
    .find((file) => {
      if (!fs.existsSync(file)) return false;
      if (!nativeImage.createFromPath(file).isEmpty()) return true;
      log.warn(`cannot decode application icon: ${file}`);
      return false;
    }) ?? null;
  if (iconPath) log.info(`application icon: ${iconPath}`);
  else log.warn("no usable application icon, close-to-tray disabled");
  const startupIntroEnabled = shouldPlayStartupIntro();
  let activeIntro: IntroController | null = null;
  let win: BrowserWindow | null = null;

  /**
   * 播一次启动动画，返回这一次的那个窗口（不播 / 已经在播时返回 null）。
   *
   * 冷启动、再点一次图标、桌宠点「打工」都走这一条：后两者只会把 `laji-agent://` 投给
   * 已经在跑的进程（`second-instance`），如果那儿只 `showWindow()`，用户点完图标好几秒
   * 什么都看不到——这段等待本身就是动画要盖住的东西。
   */
  const playIntro = (locale: Locale): IntroController | null => {
    if (!startupIntroEnabled || activeIntro !== null) return null;
    const controller = createIntroController({
      distDir: DIST_DIR,
      iconPath,
      locale,
      log: log.child("intro"),
    });
    activeIntro = controller;
    void controller.done.then(() => {
      if (activeIntro === controller) activeIntro = null;
    });
    return controller;
  };

  const intro = playIntro(readStartupLocale(userData));
  // `introDone` 只在窗口要露出来时才等；`intro.shown` 只用来把重活排到首帧之后。
  const introDone: Promise<void> = intro ? intro.done : Promise.resolve();
  if (intro) {
    log.info("startup intro enabled (intro plugin installed via the workshop; LAJI_SKIP_INTRO=1 overrides)");
  }
  const packagedInstall = isPackagedInstall(APP_ROOT);
  ensureDevAgentDataDir(APP_ROOT, packagedInstall, log);
  ensureLajiDevRepoEnv(APP_ROOT, packagedInstall, log);
  if (packagedInstall) {
    ensureDaemonConfig(log.child("config"));
    // Dev-machine parity: copy the bundled user assets (skills / experts / rules / MCP /
    // memory) the target machine is missing, then apply the bundled model + tool sections
    // to config.toml. Both are additive — anything the user already has wins.
    try {
      ensureBundledLajiData(log.child("bundled-data"));
    } catch (e) {
      log.warn(`bundled laji data seed skipped: ${describeError(e)}`);
    }
    try {
      mergeBundledConfigFile(log.child("config"));
    } catch (e) {
      log.warn(`daemon config merge skipped: ${describeError(e)}`);
    }
    // 自带皮肤包先落盘：下面的 syncPackSkinRegistry / StateStore 都需要在
    // `skins/` 已经就位的状态下扫描，否则新机器上一个包皮肤都看不见。
    try {
      ensureBundledSkins(userData, log.child("skins"));
    } catch (e) {
      log.warn(`bundled skins seed skipped: ${describeError(e)}`);
    }
  }
  log.info(
    `Laji desktop ${app.getVersion()} starting (electron ${process.versions.electron}, packaged=${app.isPackaged}, install=${packagedInstall ? "release" : "dev"})`,
  );
  process.on("uncaughtException", (err) => {
    log.error(`uncaughtException: ${describeError(err)}`);
  });
  process.on("unhandledRejection", (reason) => {
    log.error(`unhandledRejection: ${describeError(reason)}`);
  });
  if (DEV_SERVER_URL) {
    log.info(`dev renderer: ${DEV_SERVER_URL}`);
  }
  registerProtocol(log);
  handlePluginProtocol((id) => pluginStoreRef?.pluginRoot(id) ?? null);
  oauthNotifyServer = await startOAuthNotifyServer((link) => {
    if (dispatchDeepLink) dispatchDeepLink(link);
    else pendingOAuthNotify = link;
  }, log);

  // 包注册表必须先于 StateStore：它构造时就会 normalizeSettings，注册表空着的
  // 话用户选的包皮肤会被当成非法 id 抹回 default，并被随后任意一次写盘固化。
  syncPackSkinRegistry(userData);
  const store = new StateStore(userData, log.child("state"));
  // 创造模式的参考素材预览：laji-media:// 只读当前工作区里的文件。
  handleStudioMediaProtocol(() => store.currentWorkspace?.path ?? null);
  // 动画语言跟随当前设置；窗口已在前台时不再重播（那是应用内操作，不是「唤起」）。
  replayIntro = () => {
    if (win?.isVisible() === true && win.isFocused()) return;
    const controller = playIntro(store.settings.locale);
    if (controller) log.info("startup intro replay (summoned while the window was out of front)");
  };
  if (packagedInstall && !store.hadPersistedSettings) {
    let patched = applyBundledDefaultSettings(store.settings, log.child("config"));
    try {
      patched = loadPublishedUserModels(patched);
    } catch (e) {
      log.warn(`existing Code user models could not be loaded: ${describeError(e)}`);
    }
    if (patched !== store.settings) {
      store.setSettings(patched);
      store.flush();
    }
  }
  // Sync daemon config.toml budgets ([runtime]/[context]) with saved settings on every boot.
  // Idempotent: patchers return the input unchanged when values already match, so no disk write.
  try {
    writeRuntimeBudget(subagentRuntimeBudget(store.settings));
    writeContextBudget(store.settings);
    writeMemoryInduction(store.settings);
  } catch (e) {
    log.warn(`daemon budget sync failed: ${describeError(e)}`);
  }
  const workbenchPath = path.join(userData, WORKBENCH_DIR_NAME);
  fs.mkdirSync(workbenchPath, { recursive: true });
  store.ensureDefaultWorkbench(workbenchPath);
  const demoSeed = maybeAutoSeedWorkbenchDemo(
    workbenchPath,
    userSettingsPath(userData),
    log,
    process.env.NERVE_SEED_WORKBENCH_DEMO === "1" || process.env.NERVE_AUTO_WORKBENCH_DEMO === "1",
  );
  if (demoSeed) {
    store.setSession(workbenchPath, { selectedSessionRootRunId: demoSeed.selectedSessionRootRunId });
  }
  // Agent → Laji Code：工具选择（技能/MCP/专家）单向广播；反向由 Code 写自己的文件，
  // 这里监听后只补空槽位（协议见 @laji/client-core/shared/tool-defaults-bridge）。
  const publishToolDefaults = (): void => {
    try {
      publishDesktopToolDefaults(store);
    } catch (e) {
      log.warn(`desktop tool defaults publish failed: ${describeError(e)}`);
    }
  };
  store.onChange = publishToolDefaults;
  publishToolDefaults();
  const secrets = new SecretStore(path.join(userData, "secrets.bin"), safeStorage, log.child("secrets"));
  const devKeys: Record<string, string> = {};
  if (!app.isPackaged) {
    const devKeyPaths = devLocalApiKeyCandidates(APP_ROOT, process.env);
    Object.assign(devKeys, loadDevLocalApiKeys(devKeyPaths, log.child("secrets")));
  } else if (packagedInstall) {
    // Packaged Auto grants remain scoped to their original model profiles.
    Object.assign(devKeys, bundledInternalTestKeys(log.child("secrets")));
  }
  for (const [name, value] of Object.entries(devKeys)) {
    if (!process.env[name]?.trim()) process.env[name] = value;
  }
  const files = new WorkspaceFiles();
  const usage = new UsageStore(path.join(userData, "usage.json"), log.child("usage"));
  const scheduledJobs = new ScheduledJobsStore(path.join(userData, SCHEDULED_JOBS_FILE_NAME), log.child("scheduled-jobs"));
  const mcpConfig = new McpConfigFile(daemonConfigPath());
  const modelConfig = new ModelConfigFile(daemonConfigPath());
  const securityConfig = new SecurityConfigFile(daemonConfigPath());
  const mcpCustom = new McpCustomStore(mcpCustomStorePath(mcpConfig.file), mcpConfig);
  const skills = new SkillsStore({ appRoot: APP_ROOT, packaged: app.isPackaged });
  const plugins = new PluginStore({ appRoot: APP_ROOT, packaged: app.isPackaged, userDataDir: userData }, mcpCustom);
  pluginStoreRef = plugins;
  try {
    // 内置包不再首启预装（见 `BUNDLED_AUTOLOAD_IDS`）：这里只剩「补齐已装插件的皮肤」
    // 与桥接命令重写，没装过任何包时是空转，不挡启动。
    if (intro) await intro.shown;
    const seeded = await plugins.ensureBundledPlugins();
    // 桥接插件的 MCP 条目里烘着宿主 exe 的绝对路径，应用升级后要重写一次。
    plugins.syncBridgeCommands();
    // 多个内置视觉插件都在时，开箱效果仍优先用「小鲸鱼壁纸」，不让新插件改变默认观感。
    const initialSkin = seeded.skins.includes("whale-pond") ? "whale-pond" : seeded.skins[0];
    if (initialSkin && (store.settings.workbenchSkin ?? "default") === "default") {
      store.setSettings({ ...store.settings, workbenchSkin: initialSkin });
      store.flush();
      log.info(`bundled visual plugin applied: workbenchSkin=${initialSkin}`);
    }
  } catch (e) {
    log.warn(`bundled plugin seed skipped: ${describeError(e)}`);
  }
  /** 插件 `[[contributions.apps]]` 的长驻进程（桌宠/托盘/本地服务）。 */
  const pluginApps = new PluginAppsSupervisor(log.child("plugin-apps"));
  const experts = new ExpertsStore({ appRoot: APP_ROOT, packaged: app.isPackaged });
  try {
    experts.ensureBundledDefaults();
  } catch (e) {
    log.warn(`bundled experts seed skipped: ${describeError(e)}`);
  }

  const protoRoot = DaemonClient.protoRootFor(APP_ROOT);

  const resolveModelApiKey = (modelId: string): string | null => {
    const fromSecret = secrets.modelApiKey(modelId);
    if (fromSecret?.trim()) return fromSecret.trim();
    const entry = store.settings.models.find((m) => m.id === modelId);
    // 账号级 key：同一个厂商可以加多个账号（不同 Key 并存），每条 profile 读自己账号的槽。
    // 旧数据没写 accountId，`entryAccountId` 会回落到 `provider-<presetId>`，行为不变。
    if (entry) {
      const fromProvider = secrets.modelApiKey(entryAccountId(entry));
      if (fromProvider?.trim()) return fromProvider.trim();
    }
    const candidates = [
      modelApiKeyEnv(modelId),
      modelId,
      ...(entry ? apiKeyEnvNamesForPreset(entry.presetId) : []),
    ];
    for (const name of candidates) {
      const fromDev = devKeys[name]?.trim();
      if (fromDev) return fromDev;
      const fromEnv = process.env[name]?.trim();
      if (fromEnv) return fromEnv;
    }
    return null;
  };

  const syncModelConfig = (): boolean => {
    try {
      // 造梦AI（工作室皮肤）的模型是它自己的配置（`Studio/<specId>/models.json`），
      // 只是 daemon 只有一份 `config.toml`，所以在这里并进同一个 profile 段；
      // `zuomeng-` 前缀让主 agent 的选择器跳过它们。
      const studioEntries = readAllStudioModels(userData);
      const models = [...store.settings.models, ...studioEntries];
      const res = modelConfig.syncModels(models);
      if (app.isPackaged && packagedInstall &&
          !syncCliCredentials(process.resourcesPath, res.path, cliCredentials(models, secrets, devKeys))) {
        log.warn("CLI credential sync unavailable. Use laji login to authorize a local profile.");
      }
      if (res.changed) log.info(`model profiles synced (${res.path})`);
      return res.changed;
    } catch (e) {
      log.warn(`model profile sync skipped: ${describeError(e)}`);
      return false;
    }
  };
  const modelConfigChanged = syncModelConfig();

  // 安全策略：settings.json 为源，写 config.toml `[permissions]` 托管键 + 整个 `[security]` 段。
  //
  // 「始终放行 / 始终拒绝」的规则同样落到 `[permissions].allow` / `.deny`。这两个键可能
  // 早就被用户手写在配置里，而设置页一旦接管就会把它们替换掉——所以先读回来存进
  // settings.json（只做一次：有值之后 allowRules 就不再是 undefined）。
  if (store.settings.allowRules === undefined && store.settings.denyRules === undefined) {
    const inherited = securityConfig.readPermissionRules();
    if (inherited !== null) {
      store.setSettings({
        ...store.settings,
        allowRules: inherited.allow,
        denyRules: inherited.deny,
      });
      store.flush();
      log.info(
        `adopted ${inherited.allow.length + inherited.deny.length} hand-written permission rules from config.toml`,
      );
    }
  }
  const syncSecurityConfig = (): boolean => {
    try {
      const res = securityConfig.sync({
        networkConfirm: store.settings.networkConfirm,
        networkAllowDomains: store.settings.networkAllowDomains,
        allowRules: store.settings.allowRules,
        denyRules: store.settings.denyRules,
        shellIsolation: store.settings.shellIsolation,
        auditLog: store.settings.auditLog,
        stateKeepDays: store.settings.stateKeepDays,
        ...store.settings.security,
      });
      if (res.changed) log.info(`security policy synced (${res.path})`);
      return res.changed;
    } catch (e) {
      log.warn(`security policy sync skipped: ${describeError(e)}`);
      return false;
    }
  };
  syncSecurityConfig();

  const packagedBinDir = packagedInstall ? path.join(process.resourcesPath, "bin") : null;
  const devSidecarBinDir = packagedBinDir ?? devResourcesBinDir(APP_ROOT);
  if (!packagedInstall) {
    log.info(`dev sidecar search: appRoot=${APP_ROOT} bin=${devSidecarBinDir ?? "(none)"}`);
  }
  const daemon = new DesktopDaemon({
    protoRoot,
    appRoot: APP_ROOT,
    packaged: packagedInstall,
    sidecar: {
      resourcesBinDir: devSidecarBinDir,
      devReleaseDirs: packagedInstall ? [] : devReleaseDirs(APP_ROOT),
      // Child fallback: `laji daemon start` → `laji serve` (CREATE_NO_WINDOW).
      // Prefer in-process `laji_host` when packaged (`inProcess` below).
      preferDaemonBinary: false,
    },
    startTimeoutMs:
      packagedInstall && platform === "win32" ? PACKAGED_WINDOWS_START_TIMEOUT_MS : undefined,
    settings: () => ({ daemonPath: store.settings.daemonPath, autoStart: store.settings.autoStartDaemon }),
    // In-process cdylib: packaged default when DLL present; dev uses child `laji serve` unless
    // LAJI_IN_PROCESS=1 (embedded path is harder to debug and shares Electron crash domain).
    inProcess:
      process.env.LAJI_IN_PROCESS === "0" || process.env.LAJI_IN_PROCESS === "false"
        ? false
        : process.env.LAJI_IN_PROCESS === "1" ||
          (packagedInstall &&
            resolveHostLibrary({
              resourcesBinDir: packagedBinDir ?? devResourcesBinDir(APP_ROOT),
              env: process.env,
              platform,
            }) !== null),
    spawnEnv: () => {
      const env = buildDaemonSpawnEnv(store.settings, secrets, process.env, {
        devKeysPath: packagedInstall
          ? (bundledInternalTestKeysPath() ?? undefined)
          : devLocalApiKeyCandidates(APP_ROOT, process.env),
        log: log.child("secrets"),
      });
      const sidecarBin = packagedBinDir ?? devResourcesBinDir(APP_ROOT);
      if (sidecarBin) {
        // Prefix the bundled CLI directory onto the *inherited* search path, and
        // reuse the spelling that PATH already has in this process. Two traps:
        // `buildDaemonSpawnEnv` only carries keys / control-plane vars (never
        // PATH), so reading `env.PATH` here is always "" and the child would end
        // up with a single-directory PATH; and assigning a fresh `PATH` key
        // leaves the inherited `Path` beside it, which on case-insensitive
        // Windows silently wins or loses depending on write order. Either way
        // `run_terminal` then fails to resolve every bare-name executable.
        const key = envKeyOf(process.env, "PATH") ?? "PATH";
        env[key] = prependPathValue(process.env[key] ?? "", sidecarBin);
      }
      return env;
    },
    log: log.child("daemon"),
  });

  // Private-engine cleanup: dismantle `%TEMP%/laji-engine-*` dirs whose owning
  // process is gone — `laji serve` is spawned detached on purpose, so every
  // force-kill / crash / "quit with Laji Code open" leaves an engine running that
  // nothing can reach again (see engine-sweep.ts). Skipped while Laji Code runs:
  // it may still be attached to the dead instance's endpoint, which is exactly
  // the case the quit path retains the engine for.
  void (async () => {
    try {
      if (await isLajiCodeProcessRunning(log)) {
        log.info("engine sweep skipped: Laji Code is running");
        return;
      }
      const leftover = daemon.staleOwnEngineLeftover;
      const report = await sweepOrphanEngines({
        log,
        protoRoot,
        alsoStop: leftover ? [leftover] : [],
      });
      log.info(
        `engine sweep: scanned ${report.scanned}, reclaimed ${report.reclaimed.length}, kept ${report.kept.length}, failed ${report.failed.length}`,
      );
    } catch (e) {
      log.warn(`engine sweep failed: ${describeError(e)}`);
    }
  })();

  const window = () => (win && !win.isDestroyed() ? win : null);

  const sessionSettings = (): SessionSettings => ({
    model: toModelSettings(store.settings),
    defaultMode: store.settings.defaultMode,
    telemetry: store.settings.telemetry,
    locale: store.settings.locale,
    maxToolCalls: store.settings.maxToolCalls,
    maxOutputTokens: store.settings.maxOutputTokens,
    maxWallSeconds: store.settings.maxWallSeconds,
    // 权限档位热切换开关：每次 settings 变更都会重建本次快照，切开关无需重启会话。
    livePolicySwitch: store.settings.livePolicySwitch,
    resumeRunsAfterReconnect: store.settings.resumeRunsAfterReconnect,
    // Empty = registry mode: agentd injects enabled-expert catalog; model picks via subagent `agent`.
    resolveCreateRunExpert: () => "",
    // Composer 选中 daemon 尚未加载的 profile 时（config 同步漂移）先补同步再热重载，见 session.ts。
    repairModelProfiles: async () => {
      syncModelConfig();
      await applyDaemonConfigReloadSafe(daemon, log, "model profile repair");
    },
  });

  // The session host and the terminal need to push through the hub, and the hub
  // needs both of them: the reference is filled in as soon as it is constructed.
  let hubRef: IpcHub | null = null;
  let snipRef: SnipController | null = null;
  let petRef: PetWindowController | null = null;
  let dshPetRef: DshPetBridge | null = null;
  let approvalToastRef: ApprovalToastController | null = null;
  let editorWindowsRef: EditorWindowManager | null = null;
  const host: SessionHost = {
    post: (msg) => hubRef?.postSession(msg),
    postTo: (editorId, msg) => hubRef?.postSessionTo(editorId, msg),
    pushDesktop: (ev) => hubRef?.pushDesktop(ev),
    applySuggestedTitle: (workspace, id, title) => hubRef?.applySuggestedTitle(workspace, id, title),
    switchWorkspace: (p, name) => hubRef?.openWorkspace(p, name) ?? false,
    desktopSettings: () => store.settings,
    notify: (title, body) => {
      const w = window();
      if (w && w.isFocused()) return;
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: `Nerve: ${title}`, body });
      n.on("click", () => {
        const target = window();
        if (target) {
          if (!target.isVisible()) target.show();
          if (target.isMinimized()) target.restore();
          target.focus();
        }
      });
      n.show();
    },
    /** 主窗不在前台时：右下角自绘通知卡（原生通知在 Windows 上加不了按钮）。 */
    notifyApproval: (request) => {
      const w = window();
      if (w?.isFocused()) return;
      if (!approvalToastRef) {
        // 窗口还没接上（启动早期）：宁可用系统通知，也不把审批吞掉。
        host.notify(`${request.toolName} requests approval`, [request.argumentsJson, request.reason].filter((s) => s !== "").join("\n"));
        return;
      }
      approvalToastRef.enqueue(request);
    },
    /** 提问 / 计划 / 模式切换：同样只在主窗不前台时提示，卡上不内联选项。 */
    notifyAttention: (prompt) => {
      const w = window();
      if (w?.isFocused()) return;
      approvalToastRef?.enqueue(prompt);
    },
    confirm: async (message, okLabel) => {
      const options = { type: "warning" as const, buttons: [okLabel, "Cancel"], defaultId: 1, cancelId: 1, message: "Laji", detail: message };
      const w = window();
      const res = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options);
      return res.response === 0;
    },
    confirmApproval: async (message, okLabel) => {
      // 默认焦点落在 Cancel：回车不会误放行；三档里第二项是「允许本次运行全部」。
      const options = {
        type: "warning" as const,
        buttons: [okLabel, "Allow all this run", "Cancel"],
        defaultId: 2,
        cancelId: 2,
        message: "Laji",
        detail: message,
      };
      const w = window();
      const res = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options);
      return res.response === 0 ? "allow" : res.response === 1 ? "allowAll" : "deny";
    },
    readWorkspaceFile: async (root, rel) => {
      try {
        const f = await files.read(root, rel);
        return f.binary ? null : f.content;
      } catch {
        return null;
      }
    },
    searchWorkspaceFiles: async (query, limit) => {
      const root = store.currentWorkspace?.path;
      if (!root) return [];
      const cap = Math.min(200, Math.max(1, Math.floor(limit)));
      return (await files.search(root, query, cap)).map((m) => m.path);
    },
    matchWorkspaceFile: async (rel, anchors) => {
      const root = store.currentWorkspace?.path;
      if (!root) return null;
      try {
        return await files.matchFileLoose(root, rel, anchors ?? []);
      } catch {
        return null;
      }
    },
    recordUsage: (entry) => usage.record(entry),
    pinHiddenAutomationRun: (runId) => scheduledJobs.pinRun(runId),
    attachScheduledJobRun: (jobId, runId, fireId) => {
      const fid = fireId?.trim() ?? "";
      const ok =
        fid !== ""
          ? scheduledJobs.attachRunToFire(jobId, fid, runId)
          : scheduledJobs.attachRunToLatestRunningFire(jobId, runId);
      const bound = ok || scheduledJobs.attachRunToLatestRunningFire(jobId, runId);
      // 渲染器靠这一行拿到 runId（否则要等下一次 20s 轮询），详情页才能加载这次执行。
      if (bound) hubRef?.pushDesktop({ type: "automation:jobsUpdated" });
    },
    failLatestScheduledFire: (jobId, note) => {
      if (scheduledJobs.failLatestRunningFire(jobId, note)) {
        hubRef?.pushDesktop({ type: "automation:jobsUpdated" });
      }
    },
    failScheduledFire: (jobId, fireId, note) => {
      if (scheduledJobs.failScheduledFire(jobId, fireId, note)) {
        hubRef?.pushDesktop({ type: "automation:jobsUpdated" });
      }
    },
  };

  const timelineCache = new TimelineCacheStore(path.join(userData, "timeline-cache"));
  const controller = new DesktopSessionController(
    daemon,
    store,
    host,
    log.child("session"),
    sessionSettings(),
    timelineCache,
  );
  const terminals = new TerminalManager(
    {
      onData: (id, data) => {
        const ev = { type: "terminal:data" as const, id, data };
        hubRef?.pushDesktop(ev);
        editorWindowsRef?.broadcast(ev);
      },
      onExit: (id, exitCode) => {
        const ev = { type: "terminal:exit" as const, id, exitCode };
        hubRef?.pushDesktop(ev);
        editorWindowsRef?.broadcast(ev);
      },
    },
    log.child("terminal"),
  );
  const updater = new UpdaterService(
    app.isPackaged,
    path.join(process.resourcesPath, "app-update.yml"),
    log.child("updater"),
    (status) => hubRef?.pushDesktop({ type: "updater", status }),
    undefined,
    createElectronRangeFetch(),
  );

  const announcements = new AnnouncementService(log.child("announcements"));

  const appInfo = (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron ?? "",
    platform: process.platform as PlatformName,
    packaged: app.isPackaged,
    devShell: developerFeaturesEnabled(APP_ROOT),
    userDataDir: userData,
    osUser: os.userInfo().username,
    daemonLauncher: daemon.launcherDisplay(),
    endpointFile: daemon.endpointPaths.endpointFile,
  });

  const labels = () => NATIVE_LABELS[store.settings.locale];
  let quitting = false;
  const quit = () => {
    quitting = true;
    app.quit();
  };
  const tray = new TrayController({ iconPath, window, quit, labels, warn: (m) => log.warn(m) });

  const devMenuActions = developerFeaturesEnabled(APP_ROOT)
    ? {
        reload: (hard: boolean) => {
          const w = window();
          if (!w) return;
          if (hard) w.webContents.reloadIgnoringCache();
          else w.webContents.reload();
        },
        toggleDevTools: () => window()?.webContents.toggleDevTools(),
        openLogs: () => void shell.openPath(path.join(userData, "logs")),
      }
    : null;

  // settings 里只有几项由主进程绘制：locale（菜单文案）、minimizeToTray（托盘）、
  // theme/skin/accent（原生 caption）。外观类（字号/字重/指针…）只影响渲染层：
  // 每次保存都 setTitleBarOverlay + 重建菜单，会让右上角窗控区闪一下、点击也发顿。
  let appliedMenuKey = "";
  let appliedChromeKey = "";
  const applySettings = () => {
    // 单一钩子：settings 一变就把 picker 要的用户模型清单重发一份（Agent 启动 / 设置页保存 /
    // Editor 窗口改设置都走这里，所以不会漏）。内容没变时内部直接跳过写盘。
    try {
      publishDesktopUserModels(store.settings);
    } catch (e) {
      log.warn(`desktop user models publish failed: ${describeError(e)}`);
    }
    // 桌宠窗不属于 chrome 外观（改它不该重刷标题栏），所以不并进下面的 key。
    petRef?.setEnabled(store.settings.petDesktop);
    const menuKey = `${store.settings.locale}|${store.settings.minimizeToTray}`;
    if (menuKey !== appliedMenuKey) {
      appliedMenuKey = menuKey;
      tray.setEnabled(store.settings.minimizeToTray);
      tray.refreshMenu();
      installMenu(
        (command) => hubRef?.pushDesktop({ type: "command", command }),
        () => void shell.openPath(path.join(userData, "logs")),
        quit,
        labels(),
        devMenuActions,
        () => void snipRef?.open(),
      );
    }
    const w = window();
    if (!w) return;
    const theme = resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors);
    const chromeKey = `${theme}|${store.settings.workbenchSkin}|${store.settings.workbenchSkinAccent}`;
    if (chromeKey === appliedChromeKey) return;
    appliedChromeKey = chromeKey;
    applyTitleBarOverlay(w, theme, undefined, store.settings.workbenchSkin, store.settings.workbenchSkinAccent);
  };

  const editorWindows = new EditorWindowManager({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    iconPath,
    store,
    files,
    terminals,
    appInfo,
    agentWindow: window,
    focusAgent: (workspace) => {
      const w = window();
      if (w) {
        if (w.isMinimized()) w.restore();
        w.show();
        w.focus();
      }
      hubRef?.openWorkspace(workspace);
    },
    syncAgentDesktop: (ev) => hubRef?.pushDesktop(ev),
    syncSessionWorkspace: (p) => {
      hubRef?.openWorkspace(p);
    },
    listRuns: () => hubRef!.listRuns(),
    openRun: (runId, workspaceRoot) => hubRef!.openRunFromSidebar(runId, workspaceRoot),
    dismissRun: (workspaceRoot, sessionRootRunId) => hubRef!.dismissSidebarRun(workspaceRoot, sessionRootRunId),
    daemonConnection: () => daemon.connection,
    daemonReconnect: async () => {
      await daemon.recoverConnection();
      return daemon.connection;
    },
    sessionInit: () => hubRef!.sessionInit(),
    setEditorContext: (editor) => controller.setEditorContext(editor),
    skillsList: () => hubRef!.skillsList(),
    mcpList: () => hubRef!.mcpList(),
    completeRequest: (params) => hubRef!.completeRequest(params),
    onSettingsChanged: applySettings,
    onEditorWindowsChanged: () => hubRef?.broadcastEditorWindows(),
    log: log.child("editor"),
  });
  editorWindowsRef = editorWindows;

  const zaomengWindow = createZaomengController({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    iconPath,
    theme: () => resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors),
    agentWindow: window,
    log: log.child("zaomeng"),
  });

  /**
   * 首帧皮肤就绪信号（renderer → main 的 `ui:ready`）：渲染层应用完持久化的 settings
   * 并把皮肤包 CSS 注入完之后上报一次。主窗口必须等这个信号才显示 —— 否则会先画
   * 一帧默认皮肤，等 settings 到达后再重渲染切走，用户看到的就是「启动闪一下」。
   */
  let uiReady = false;
  const uiReadyWaiters: Array<() => void> = [];
  const markUiReady = (): void => {
    if (uiReady) return;
    uiReady = true;
    for (const fn of uiReadyWaiters.splice(0)) fn();
  };
  /** @param timeoutMs 兜底：渲染层没上报（崩了 / 老版本无此通道）时也必须出窗口。 */
  const whenUiReady = (timeoutMs: number): Promise<void> => {
    if (uiReady) return Promise.resolve();
    return new Promise<void>((resolve) => {
      uiReadyWaiters.push(resolve);
      setTimeout(resolve, timeoutMs);
    });
  };

  /** Renderer-reported theme: the Agent window's `titleBarOverlay` follows what is actually painted.
   *  `chromeColor`（可省）：壁纸模式下渲染层算出的 caption 染色（壁纸顶部主色 + scrim）。 */
  const applyChromeTheme = (
    theme: "light" | "dark",
    dimmed = false,
    workbenchSkin = "",
    accent?: string,
    chromeColor?: string,
  ): void => {
    const w = window();
    if (w) applyTitleBarOverlay(w, theme, dimmed, workbenchSkin, accent ?? store.settings.workbenchSkinAccent, chromeColor ?? "");
  };

  /**
   * 插件用 `${env:LAJI_PET_EXE}` 指向自己的可执行文件，所以这个值必须是「猜的最新结果」：
   * 用户在环境里显式设过就一律不动；我们猜的则每次 sync 前重算一次 —— 启动时插件还没装
   * （市场装完才 `bin/` 落地），一次性写入会让插件自带的 exe 永远输给更早扫到的旧副本，
   * 表现为桌宠还在跑旧包里的界面（如「小口袋」退回整页设置）。
   * 顺序：市场装好的插件自带的 `bin/`（新布局）先，再是早先手动解压的目录。
   */
  const petExeSetByUser = Boolean(process.env.LAJI_PET_EXE?.trim());
  const refreshPetExeEnv = (): void => {
    if (petExeSetByUser) return;
    const pluginDir = installedPluginDir("com.nerve.laji-pet");
    const guessed = findDshPetExe(
      [
        ...(pluginDir === null ? [] : [path.join(pluginDir, "bin")]),
        path.join(userData, "laji-pet"),
        path.join(userData, "dsh-pet"),
        path.join(app.getPath("temp"), "laji-pet-dl"),
      ],
      log.child("pet-dsh"),
    );
    if (guessed !== null && guessed !== process.env.LAJI_PET_EXE) {
      log.child("pet-dsh").info(`laji pet: LAJI_PET_EXE → ${guessed}`);
      process.env.LAJI_PET_EXE = guessed;
    }
  };

  const hub = new IpcHub({
    window,
    daemon,
    controller,
    store,
    secrets,
    files,
    terminals,
    updater,
    announcements,
    usage,
    scheduledJobs,
    mcpConfig,
    modelConfig,
    syncModelProfiles: syncModelConfig,
    modelKeyPresent: (modelId) => resolveModelApiKey(modelId) !== null,
    syncSecurityPolicy: syncSecurityConfig,
    mcpCustom,
    skills,
    plugins,
    pluginApps,
    refreshPetExe: refreshPetExeEnv,
    experts,
    sessionSettings,
    appInfo,
    onSettingsChanged: applySettings,
    applyChromeTheme,
    onUiReady: markUiReady,
    editorWindows,
    openZaomeng: () => zaomengWindow.open(),
    isZaomengTrusted: (sender) => zaomengWindow.isTrusted(sender),
    appRoot: APP_ROOT,
    log: log.child("ipc"),
    startSnip: () => snipRef?.open() ?? Promise.resolve(),
    // 聊天框里说「打开豆包」→ 桌宠真的走过去点开；只透传应用名，不带正文。
    onUserPrompt: (text) => {
      const app = parseOpenIntent(text);
      if (app) dshPetRef?.openApp(app);
    },
  });
  hubRef = hub;
  snipRef = createSnipController({
    distDir: DIST_DIR,
    locale: () => store.settings.locale,
    mainWindow: window,
    pushDesktop: (ev) => hub.pushDesktop(ev),
    log: log.child("snip"),
  });
  snipRef.install();
  petRef = createPetWindowController({
    distDir: DIST_DIR,
    iconPath,
    devServerUrl: DEV_SERVER_URL,
    log: log.child("pet"),
  });
  // applySettings 可能早于本行跑过（store 初始化阶段），这里补一次初始同步。
  petRef.setEnabled(store.settings.petDesktop);
  // 桌宠进程归插件（`[[contributions.apps]]`），宿主只剩事件文件桥。
  dshPetRef = createDshPetBridge({ userDataDir: userData, log: log.child("pet-dsh") });
  refreshPetExeEnv();
  // 插件声明的长驻程序（如桌宠）先起，pet-dsh 看得到占用的可执行文件就不会重复拉起。
  pluginApps.sync();
  // 会话消息只观察不回写：桌宠联动是旁路，失败不影响会话投递。
  // 每条都带当前任务标签（会话标题），桌宠才能说出「在做什么」而不只是「在忙」。
  hub.observeSession((msg) => dshPetRef?.push({ ...msg, task: controller.currentTaskLabel() }));
  // 审批在任意来源被决定（卡片 / 快捷键 / daemon 超时）后，通知窗里那条同步出栈；
  // 提问 / 计划 / 模式切换在主窗里处理完同样要收掉应用外那一条。
  hub.observeSession((msg) => {
    if (
      msg.type === "approvalDecided"
      || msg.type === "questionsDecided"
      || msg.type === "planDecided"
      || msg.type === "modeSwitchDecided"
    ) {
      approvalToastRef?.dismiss(msg.callId);
    }
  });
  approvalToastRef = createApprovalToastController({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    log: log.child("approval-toast"),
    locale: () => store.settings.locale,
    theme: () => resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors),
    // 贴主窗所在显示器的右下角：副屏办公时不把通知丢到主屏。
    workArea: () => {
      const w = window();
      return w ? screen.getDisplayMatching(w.getBounds()).workArea : screen.getPrimaryDisplay().workArea;
    },
    onDecision: (request, choice) => {
      void controller.approve(request.runId, request.callId, choice, "notification").catch((err: unknown) => {
        log.warn(`approval toast decision failed: ${String(err)}`);
      });
    },
    onLocate: () => {
      const w = window();
      if (!w) return;
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    },
  });
  petRef.setEnabled(store.settings.petDesktop);
  const mcpCustomWatcher = watchMcpCustomStore({
    store: mcpCustom,
    log: log.child("mcp-watch"),
    onSynced: async (res) => {
      await applyDaemonConfigReloadSafe(daemon, log, "mcp-custom.json edit");
      const parts: string[] = [];
      if (res.synced.length > 0) parts.push(`updated ${res.synced.join(", ")}`);
      if (res.removed.length > 0) parts.push(`removed ${res.removed.join(", ")}`);
      hub.postSession({ type: "notice", level: "info", message: `MCP config reloaded: ${parts.join("; ")}` });
    },
    onInvalid: (errors) => {
      const detail = errors.map((e) => `${e.name}: ${e.message}`).join("; ");
      hub.postSession({ type: "notice", level: "error", message: `MCP config not applied: ${detail}` });
    },
  });
  // config.toml 也会被模型 / 安全同步器重写；若它们弄丢了 `[[mcp.servers]]` 块，这里从
  // mcp-custom.json 补回去，避免页面上的连接器变成 daemon 不认识的孤儿条目。
  const restored = mcpCustom.syncMissingToConfig();
  if (restored.synced.length > 0) {
    log.info(`mcp custom entries restored to config.toml: ${restored.synced.join(", ")}`);
    void applyDaemonConfigReloadSafe(daemon, log, "mcp custom restore");
  }
  for (const e of restored.errors) {
    log.warn(`mcp custom ${e.name} not restored: ${e.message}`);
  }
  const codeToolDefaultsWatcher = watchCodeToolDefaults(
    store,
    log.child("code-tool-defaults"),
    process.env,
    (states) => {
      // Code 改的输入框状态（mode / 工具面 / 沙箱 / 记忆档位 / 模型）。当前工作区走 controller：
      // 它会 `remember()` 并补发 frame，Agent 窗口立即跟随；其他工作区写 store，
      // 切过去时由 `session.ts` 的 `remembered` 读取生效。
      for (const { path: wsPath, state } of states) {
        if (wsPath === store.currentWorkspace?.path) controller.applyRemoteComposerState(state);
        else store.setSession(wsPath, sessionPatchFromComposerState(state));
      }
    },
  );
  hub.install({
    editorTrusted: (sender) => editorWindows.isTrusted(sender),
    editorInvoke: (event, raw) => editorWindows.onInvoke(event, raw),
  });

  const scheduledJobRunnerDeps = () => ({
    store,
    scheduledJobs,
    controller,
    openWorkspace: (p: string) => hub.openWorkspace(p),
    userDataDir: userData,
    defaultModelId: () => controller.scheduledAutomationModelId(),
    log: log.child("scheduled-run"),
    onJobsUpdated: () => hub.pushDesktop({ type: "automation:jobsUpdated" }),
  });

  const scheduledJobTicker = new ScheduledJobTicker(
    scheduledJobs,
    log.child("scheduled-ticker"),
    (payload) => {
      hub.pushDesktop({ type: "automation:fire", ...payload });
      void runScheduledJobFire(scheduledJobRunnerDeps(), payload);
    },
  );
  scheduledJobTicker.start();
  app.on("will-quit", () => scheduledJobTicker.stop());
  if (DEV_SERVER_URL) {
    try {
      webBridge = await startWebBridgeServer(
        {
          meta: () => {
            const w = window();
            return {
              platform: process.platform as PlatformName,
              displayScale: screen.getPrimaryDisplay().scaleFactor,
              rendererZoom: w && !w.isDestroyed() ? w.webContents.getZoomFactor() : 1,
            };
          },
          dispatchInvoke: (raw) => {
            const method = ipcMethod(raw);
            ipcCounts.set(method, (ipcCounts.get(method) ?? 0) + 1);
            return hub.dispatchInvoke(raw);
          },
          dispatchSession: (raw) => hub.dispatchSession(raw),
          subscribe: (listener) => hub.subscribeWeb(listener),
        },
        log.child("web-bridge"),
      );
    } catch (err) {
      log.error(`browser bridge not started: ${describeError(err)}`);
    }
  }

  // Renderer introspection for the agent (`builtin:app_probe` / `app_eval` / `app_input`).
  // Started in every mode, including packaged builds — the agent only needs a window to drive.
  try {
    hostDebug = await startHostDebugServer(
      {
        listTargets: () => {
          const w = window();
          return w && !w.isDestroyed() ? [w.getTitle() || "main"] : [];
        },
        eval: async (_target, expression) => {
          const w = window();
          if (!w) throw new Error("Laji desktop window is not available");
          return w.webContents.executeJavaScript(expression, true);
        },
        input: async (_target, event) => {
          const w = window();
          if (!w) throw new Error("Laji desktop window is not available");
          sendHostDebugInput(w, event);
        },
        probe: async (_target, opts) => {
          const w = window();
          if (!w) throw new Error("Laji desktop window is not available");
          const call = `(${HOST_DEBUG_PROBE_SOURCE})(${JSON.stringify({
            durationMs: opts.durationMs,
            root: opts.root,
          })})`;
          return w.webContents.executeJavaScript(call, true);
        },
        ipcCounters: () => Object.fromEntries(ipcCounts),
      },
      log.child("host-debug"),
    );
  } catch (err) {
    log.error(`host-debug bridge not started: ${describeError(err)}`);
  }

  daemon.onChange((state) => {
    hub.postSession({ type: "connection", connection: state });
    if (state.status === "connected") {
      void controller.syncActiveSessionAfterReconnect();
      void (async () => {
        try {
          const client = await daemon.ensureClient();
          const dirty = await reconcileScheduledJobFires(scheduledJobs, client);
          if (dirty) hub.pushDesktop({ type: "automation:jobsUpdated" });
        } catch {
          /* daemon warming */
        }
      })();
    }
  });

  installEngineWatchdog(daemon.manager, {
    enabled: app.isPackaged && store.settings.autoStartDaemon,
    log: log.child("engine-watchdog"),
    recover: () => daemon.recoverConnection(),
  });
  nativeTheme.on("updated", () => {
    const dark = nativeTheme.shouldUseDarkColors;
    const themeEv = { type: "systemTheme" as const, dark };
    hub.pushDesktop(themeEv);
    editorWindows.broadcast(themeEv);
    publishDesktopThemeSync(store.settings.theme);
    const theme = resolveTheme(store.settings.theme, dark);
    const w = window();
    if (w)
      applyTitleBarOverlay(
        w,
        theme,
        undefined,
        store.settings.workbenchSkin,
        store.settings.workbenchSkinAccent,
      );
  });

  installContentSecurityPolicy(DEV_SERVER_URL);
  publishDesktopThemeSync(store.settings.theme);
  publishDesktopUiPrefs(store.settings);
  publishSharedSettings(store.settings);
  // Laji Code's edits land in the same `settings:set` path the settings page uses, so daemon
  // reload, restarts and the renderer broadcast have one implementation.
  watchSharedSettings(
    () => store.settings,
    (next) => {
      void hub.applySettingsFromPeer(next).catch((e: unknown) => {
        log.warn(`apply code settings failed: ${describeError(e)}`);
      });
    },
    log.child("settings-sync"),
  );
  // 主题反向同步：Code 设置页改的主题写在同一份桥接文件里，这里接纳它。
  watchDesktopThemeSync(
    () => store.settings.theme,
    (theme) => {
      void hub.applySettingsFromPeer({ ...store.settings, theme }).catch((e: unknown) => {
        log.warn(`apply code theme failed: ${describeError(e)}`);
      });
    },
    log.child("theme-sync"),
  );
  // 先落地一次设置（含 `desktop-user-models.json` 的首次发布），再挂 Code 侧模型监听：
  // 顺序反过来时首启文件尚不存在，监听会把内置默认模型读成空清单，连带写坏 config.toml 路由。
  applySettings();
  // 自定义模型同理：Code 设置页能增删/启停，回到这里的 settings 才写得进 config.toml。
  watchDesktopUserModels(
    () => store.settings,
    (next) => {
      void hub.applySettingsFromPeer(next).catch((e: unknown) => {
        log.warn(`apply code user models failed: ${describeError(e)}`);
      });
    },
    log.child("user-models-sync"),
  );

  const engineReadyFlag = path.join(userData, "flags", "engine-ready-once");
  const engineReadyOnce = (): boolean => fs.existsSync(engineReadyFlag);
  const markEngineReadyOnce = (): void => {
    fs.mkdirSync(path.dirname(engineReadyFlag), { recursive: true });
    fs.writeFileSync(engineReadyFlag, `${Date.now()}\n`, "utf8");
  };

  /** Start or connect to engine; returns true when Ping succeeds. */
  const bootEngine = async (): Promise<boolean> => {
    hub.postSession({
      type: "connection",
      connection: {
        status: "starting",
        version: null,
        socketPath: daemon.connection.socketPath,
        detail: null,
        disconnectedSinceMs: null,
      },
    });
    try {
      await ensureDaemonProfilesFresh(daemon, store.settings.models, modelConfigChanged, log);
      if (store.settings.autoStartDaemon) {
        if (daemon.connection.status !== "connected") {
          await daemon.ensureClient();
        }
        if (app.isPackaged) {
          await daemon.ensureSidecarVersionFresh();
        }
      } else if (!(await daemon.probe())) {
        hub.postSession({ type: "connection", connection: daemon.connection });
        return false;
      }
      const ok = daemon.connection.status === "connected";
      if (ok) {
        log.info(`engine ready (${daemon.connection.version ?? "?"}) at ${daemon.connection.socketPath}`);
        // 插件桥的 MCP 由引擎「按需连接」：重启后主动连一次，用户不必去 MCP 页点重连。
        void connectPluginBridges(plugins, daemon, log);
      }
      hub.postSession({ type: "connection", connection: daemon.connection });
      return ok;
    } catch (e) {
      log.warn(`engine startup failed: ${describeError(e)}`);
      hub.postSession({ type: "connection", connection: daemon.connection });
      return false;
    }
  };

  const useStartupGate = shouldUseStartupGate(APP_ROOT, packagedInstall);
  if (useStartupGate) {
    log.info("startup splash gate enabled (wait for engine before showing main window)");
  } else if (process.env.LAJI_SKIP_STARTUP_GATE === "1") {
    log.info("startup splash gate skipped (LAJI_SKIP_STARTUP_GATE)");
  }
  let splash: SplashController | null = null;

  win = createMainWindow({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    iconPath,
    bounds: store.windowBounds,
    theme: resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors),
    showOnReady: !useStartupGate,
    onBounds: (b) => store.setWindowBounds(b),
    log: log.child("window"),
  });
  win.on("closed", () => {
    win = null;
  });
  // 主窗口真正露过面之后才允许 `activate` 把它叫回来：macOS 启动时也会发一次 `activate`，
  // 那时窗口还在启动闸门/开场动画后面，不能被抢先 show 出来。
  let windowRevealedOnce = false;
  // 主窗口当前是否在前台：Dock 图标点击要先分清「应用已在最前」和「从后台切回来」。
  let mainWindowFocused = false;
  win.on("show", () => {
    windowRevealedOnce = true;
  });
  win.on("focus", () => {
    mainWindowFocused = true;
  });
  win.on("blur", () => {
    mainWindowFocused = false;
  });

  const revealMainWindow = (): void => {
    const w = window();
    if (!w || w.isDestroyed()) return;
    const show = (): void => {
      if (w.isDestroyed()) return;
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
      log.info("main window shown");
    };
    // 等首帧皮肤就绪再显示：settings 已应用 + 包 CSS 已注入，窗口出来的第一眼就是
    // 用户选的那个皮肤。直接 show() 会先露出默认皮肤再切走（启动闪一下）。
    const showWhenSkinned = (): void => {
      void whenUiReady(1_500).then(() => {
        if (w.isDestroyed()) return;
        show();
      });
    };
    if (w.webContents.isLoading()) {
      log.info("main window waiting for renderer load before show");
      w.webContents.once("did-finish-load", showWhenSkinned);
      // Vite first optimize can exceed engine boot; never leave the user with no window.
      setTimeout(() => {
        if (!w.isDestroyed() && !w.isVisible()) {
          log.warn("main window show timeout while renderer still loading; showing anyway");
          show();
        }
      }, 120_000);
      return;
    }
    showWhenSkinned();
  };

  if (useStartupGate) {
    splash = createSplashController({
      distDir: DIST_DIR,
      iconPath,
      locale: store.settings.locale,
      log: log.child("splash"),
    });
    splash.showLoading();
    void (async () => {
      // Boot immediately: the intro plays while the engine starts, so the video
      // costs nothing on a slow engine. Only revealing a panel waits for it.
      let booting = bootEngine();
      let autoBootRetries = 0;
      while (true) {
        const ok = await booting;
        if (ok) {
          markEngineReadyOnce();
          // The video owns the screen until its fade-out ends; revealing the main
          // window under it would freeze on the last frame instead.
          await introDone;
          intro?.close();
          splash?.close();
          splash = null;
          revealMainWindow();
          return;
        }
        const engineCode = classifyEngineError(daemon.connection.detail);
        if (daemon.connection.detail?.trim()) {
          log.warn(`engine boot failed (engineering): ${daemon.connection.detail.trim()}`);
        }
        // A cold in-process engine can miss the first deadline while the main thread is
        // still busy (index build, git status). Retry with a growing backoff before showing
        // the error panel, which otherwise asks the user to click Retry while the engine is
        // already coming up.
        if (autoBootRetries < 2) {
          autoBootRetries += 1;
          const wait = 3_000 * autoBootRetries;
          log.warn(`engine boot auto-retry ${autoBootRetries}/2 in ${wait}ms`);
          await new Promise<void>((resolve) => setTimeout(resolve, wait));
          booting = bootEngine();
          continue;
        }
        // Same reason as the success path: the error panel would be hidden behind
        // the always-on-top intro window.
        await introDone;
        const action = await splash!.showError(engineCode);
        if (action === "quit") {
          quitting = true;
          intro?.close();
          app.quit();
          return;
        }
        splash!.showLoading();
        autoBootRetries = 0;
        booting = bootEngine();
      }
    })();
  } else {
    void bootEngine();
  }
  // Close-to-tray: hide instead of closing while the setting is on and the app is not quitting.
  // Minimise is deliberately NOT intercepted on any platform: 最小化必须走系统原生行为，
  // 任务栏 / Dock 按钮和缩略图才在，再点一下就还原（win.hide() 会把它们一并弄没）。
  win.on("close", (event) => {
    if (quitting) return;
    if (win && tray.interceptHide(win)) event.preventDefault();
  });
  win.webContents.on("did-finish-load", () => {
    // Renderer (re)loaded: hand it the remembered workspace so the session controller and sidebar agree.
    if (!store.currentWorkspace) {
      store.ensureDefaultWorkbench(workbenchPath);
    }
    const current = store.currentWorkspace;
    if (current) {
      hub.openWorkspace(current.path);
      controller.restoreAfterRendererLoad(current.path, current.name);
    }
    hub.pushDesktop({ type: "systemTheme", dark: nativeTheme.shouldUseDarkColors });
    if (pendingLink && pendingLink.action !== "oauth") {
      const link = pendingLink;
      pendingLink = null;
      if (dispatchDeepLink) dispatchDeepLink(link);
      else if (link.action === "open" || link.action === "focus") openLink?.(link);
    }
  });

  // 新格子第一次用时，把 `Pet/.laji` 里的人设/媒体搬一份进去。只在目标 `.laji` 还不
  // 存在时做（之后用户的修改就以自己的为准，不再被老目录覆盖）。失败只记 warn：
  // 拷不动人设也不该拦着人聊。
  const inheritPetSpace = (base: string, dir: string) => {
    const from = path.join(base, ".laji");
    const to = path.join(dir, ".laji");
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) return;
      fs.cpSync(from, to, { recursive: true, errorOnExist: false, force: false });
      log.info(`pet space ${path.basename(dir)} inherited from ${from}`);
    } catch (err) {
      log.warn(`pet space inherit failed: ${String(err)}`);
    }
  };

  // Pet asks get one workspace per character, so the sidebar groups them under the pet's
  // own name instead of landing in whatever project is open.
  //
  // `<userData>/Pet/<id>`：每只桌宠一个目录。老布局是所有人的 `Pet` 一个格子，切角色会
  // 把另一只的会话混在一起；per-pet 目录之后，谁的历史只属于谁，并且侧栏取末段当标题，
  // 于是每组显示的是那只的名字。老会话仍在 `Pet` 根上，`isCompanionSpacePath` 两层都认。
  //
  // 人设/记忆文件（`pet-persona.md`、`media/`）在 Python 那边按 `Pet/.laji` 定位，
  // 所以换新格子时把老 `.laji` 的东西补进去，免得用户看到一只「失忆」的宠物。
  const petSpacePath = (character?: string | null) => {
    const base = path.join(app.getPath("userData"), PET_SPACE_DIR_NAME);
    const id = (character ?? "").trim();
    const dir = id === "" ? base : path.join(base, id);
    fs.mkdirSync(dir, { recursive: true });
    if (dir !== base) inheritPetSpace(base, dir);
    return dir;
  };

  dispatchDeepLink = (link) => {
    if (link.action === "oauth") {
      // OAuth UI is on the browser callback page; bring Agent to front without modal/toast.
      tray.showWindow();
      if (link.status === "error") {
        const server = link.server.trim() !== "" ? link.server : "MCP";
        log.warn(`MCP OAuth failed for ${server}${link.detail ? `: ${link.detail}` : ""}`);
      }
      return;
    }
    if (link.action === "plugin") {
      // Pet 「小口袋」 →宿主里的桌宠管家面板。先把窗口露出来，否则面板开在看不见的地方。
      tray.showWindow();
      hub.pushDesktop({ type: "openPluginEntry", key: link.key });
      return;
    }
    if (link.action === "ask") {
      // External ask (desktop pet): come forward with the text staged, never sent on its own.
      const target = link.workspace ?? (link.from === "pet" ? petSpacePath(link.pet) : null);
      if (link.run !== null && target !== null) {
        // 桌宠带着会话来的：直接打开那一轮的聊天框（会自己切到它的工作区），
        // 不需要也不该再预填输入框——用户要看的是已经发生的那段对话。
        tray.showWindow();
        const runId = link.run;
        // 分组名由工作区目录末段推导（`Pet/<角色 id>` → 那只的名字），不用再传。
        void hubRef?.openRunFromSidebar(runId, target).catch((err: unknown) => {
          log.warn(`deep link: open run ${runId} failed: ${String(err)}`);
        });
        return;
      }
      if (target !== null) openLink?.({ action: "focus", workspace: target });
      tray.showWindow();
      if (link.text !== "") hub.pushDesktop({ type: "composerPrefill", text: link.text });
      return;
    }
    openLink?.(link);
  };

  const bootOAuthLink = deepLinkFromArgv(process.argv);
  if (bootOAuthLink?.action === "oauth") dispatchDeepLink(bootOAuthLink);
  if (pendingOAuthNotify) {
    dispatchDeepLink(pendingOAuthNotify);
    pendingOAuthNotify = null;
  }

  openLink = (link) => {
    if (!fs.existsSync(link.workspace) || !fs.statSync(link.workspace).isDirectory()) {
      log.warn(`deep link ignored: ${link.workspace} is not a directory`);
      hub.postSession({ type: "notice", level: "error", message: `deep link: ${link.workspace} is not a directory` });
      return;
    }
    if (!hub.openWorkspace(link.workspace)) {
      hub.postSession({ type: "notice", level: "error", message: "deep link: cancel the current run before switching workspaces" });
      return;
    }
    log.info(`deep link opened workspace ${link.workspace}`);
    tray.showWindow();
  };

  // macOS 点 Dock 图标发的是 `activate`：窗口已在前台就收进 Dock（走系统 miniaturize，见上面
  // 的 minimize 监听），否则把窗口叫回来（最小化到 Dock、关闭到托盘藏起来的都走这里）。
  // 首启那一次由 windowRevealedOnce 挡掉。
  app.on("activate", () => {
    if (!windowRevealedOnce) return;
    const w = window();
    if (!w) return;
    if (mainWindowFocused && w.isVisible() && !w.isMinimized()) {
      w.minimize();
      return;
    }
    tray.showWindow();
  });

  app.on("second-instance", (_event, argv) => {
    // 再点图标（新进程拿不到单实例锁就会落到这里）先上动画，再露主窗口。
    replayIntro?.();
    tray.showWindow();
    const link = deepLinkFromArgv(argv);
    if (link) dispatchDeepLink?.(link);
  });

  if (updater.init()) void updater.check();
  // `init()` 和首次 `check()` 都早于渲染层订阅：那时的 `pushDesktop` 没有接收方，
  // 渲染层 `state.updater` 就停在 undefined——侧栏不出胶囊，检查更新弹窗一直停在
  // 「检查中」（updater 为 null 时 check() 直接返回，不会再补推）。UI 就绪后补发一次。
  void whenUiReady(20_000).then(() => {
    hubRef?.pushDesktop({ type: "updater", status: updater.current });
  });

  let shuttingDown = false;
  app.on("before-quit", (event) => {
    quitting = true;
    if (shuttingDown) return;
    shuttingDown = true;
    event.preventDefault();
    void shutdown().finally(() => app.quit());
  });
  app.on("window-all-closed", () => {
    // With the tray active the window is hidden, not closed; this only fires for a real close.
    if (process.platform !== "darwin") app.quit();
  });

  async function shutdown(): Promise<void> {
    log.info("shutting down");
    if (scheduledJobs.markRunningFiresInterrupted("app_closed")) {
      hubRef?.pushDesktop({ type: "automation:jobsUpdated" });
    }
    snipRef?.dispose();
    snipRef = null;
    petRef?.dispose();
    petRef = null;
    approvalToastRef?.dispose();
    approvalToastRef = null;
    dshPetRef?.dispose();
    dshPetRef = null;
    pluginApps.stopAll();
    oauthNotifyServer?.close();
    oauthNotifyServer = null;
    webBridge?.close();
    webBridge = null;
    hostDebug?.close();
    hostDebug = null;
    mcpCustomWatcher.dispose();
    codeToolDefaultsWatcher.dispose();
    controller.dispose();
    terminals.disposeAll();
    tray.dispose();
    store.flush();
    usage.flush();
    // Private engine: always stop the owned child on quit (parent owns lifecycle).
    // Shared / legacy: packaged builds stop; dev keeps `laji serve` for Vite reload.
    // Code still attached via injected endpoint → retainIf skips shutdown.
    const keepEngineDev =
      !app.isPackaged && !daemon.privateEngine && process.env.LAJI_KEEP_ENGINE !== "0";
    if (keepEngineDev) {
      log.info("dev mode: leaving shared daemon running (set LAJI_KEEP_ENGINE=0 to stop)");
    } else {
      const retainedByCode = isLajiCodeProcessRunning(log);
      await daemon.shutdownIfOwned({
        retainIf: () => retainedByCode,
        retainReason: "leaving engine running while Laji Code is open",
      });
      // We stopped the owned daemon, so the published endpoint now points at a dead address:
      // drop it (only when it is still ours) instead of handing the next reader a stale port.
      // Kept when Laji Code is still attached, since that engine stays alive.
      if (!retainedByCode) daemon.unpublishSharedEndpoint();
    }
    daemon.dispose();
  }
}

/**
 * Register `laji://` for this executable. Packaged builds are also
 * registered by the installer (electron-builder `protocols`); in development the
 * registration points at the electron binary with the app path as argument.
 */
function registerProtocol(log: { info(m: string): void; warn(m: string): void }): void {
  // Dev: always register the app directory (never a CLI flag). Clears stale handlers that
  // pointed argv[1] at `--disable-gpu` and caused repeated Electron error dialogs on Windows.
  if (!app.isPackaged) {
    app.removeAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  }
  const appPath = resolveElectronAppArgvPath(APP_ROOT);
  const execPath =
    platform === "win32" && !app.isPackaged
      ? resolveWindowsBrandedExecutable(process.execPath)
      : process.execPath;
  const ok = app.isPackaged
    ? app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)
    : app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, execPath, [appPath]);
  if (ok) log.info(`protocol ${DEEP_LINK_SCHEME}:// registered for this executable`);
  else log.warn(`protocol ${DEEP_LINK_SCHEME}:// could not be registered (another handler or no permission)`);
}
