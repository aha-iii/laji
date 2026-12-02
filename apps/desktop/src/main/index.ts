// Electron main entry: wires state → secrets → daemon → session → window → IPC.
// Single instance; on quit the daemon is stopped only if this app started it.
// Deep links (`laji://open?workspace=…`) arrive as argv (first or second
// instance) or `open-url` (macOS) and switch the window to that workspace.

import { Notification, app, dialog, nativeTheme, safeStorage, shell } from "electron";
import type { BrowserWindow } from "electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { platform } from "node:process";

import { DaemonClient } from "@laji/client-core/daemon/client";
import { describeError } from "@laji/client-core/daemon/errors";

import type { DeepLink } from "../shared/deep-link";
import { DEEP_LINK_SCHEME, deepLinkFromArgv, parseDeepLink } from "../shared/deep-link";
import type { AppInfo, PlatformName } from "../shared/desktop-messages";
import { toModelSettings, resolveTheme, type Locale } from "../shared/settings";
import { modelApiKeyEnv } from "../shared/user-models";
import { WORKBENCH_DIR_NAME } from "../shared/state";
import { DesktopDaemon } from "./daemon";
import { CursorInferenceProxy } from "./cursor-proxy";
import {
  CURSOR_INFERENCE_BASE_URL,
  isLocalCursorInferenceHost,
} from "../shared/cursor-inference";
import { WorkspaceFiles } from "./files";
import { IpcHub } from "./ipc";
import { createLogger } from "./log";
import { McpConfigFile, daemonConfigPath } from "./mcp-config-file";
import { ModelConfigFile } from "./model-config-file";
import { McpCustomStore, mcpCustomStorePath } from "./mcp-custom-store";
import { SkillsStore } from "./skills-store";
import { PluginStore } from "./plugin-store";
import { ExpertsStore } from "./experts-store";
import { installMenu } from "./menu";
import type { MenuLabels } from "./menu";
import { SecretStore, buildDaemonSpawnEnv, devLocalApiKeyCandidates, hydrateUserApiKeyEnv, loadDevLocalApiKeys, resolveCursorApiKey } from "./secrets";
import { DesktopSessionController } from "./session";
import type { SessionHost, SessionSettings } from "./session";
import { devReleaseDirs, devResourcesBinDir } from "./sidecar";
import { StateStore } from "./state-store";
import { TerminalManager } from "./terminal";
import { TrayController } from "./tray";
import type { TrayLabels } from "./tray";
import { UpdaterService } from "./updater";
import { UsageStore } from "./usage-store";
import { createMainWindow, installContentSecurityPolicy, applyTitleBarOverlay } from "./window";
import { maybeAutoSeedWorkbenchDemo } from "./workbench-demo-seed";
import { TimelineCacheStore } from "./timeline/timeline-cache";

/** `apps/desktop` in development, the asar root when packaged (dist/ sits next to package.json in both). */
const APP_ROOT = path.resolve(__dirname, "..", "..");
const DIST_DIR = path.join(APP_ROOT, "dist");
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL ?? null;

/** Native menu / tray labels per UI locale (the renderer catalogue is not reachable from the main process). */
const NATIVE_LABELS: Record<Locale, MenuLabels & TrayLabels> = {
  "zh-CN": {
    file: "文件",
    newTask: "新建任务",
    palette: "命令面板…",
    usage: "用量",
    mcp: "MCP 服务器",
    wizard: "重新运行设置向导",
    settings: "设置",
    quit: "退出",
    view: "视图",
    toggleSidebar: "切换侧栏",
    togglePanel: "切换面板",
    help: "帮助",
    openLogs: "打开日志目录",
    show: "显示窗口",
  },
  en: {
    file: "File",
    newTask: "New Task",
    palette: "Command Palette…",
    usage: "Usage",
    mcp: "MCP Servers",
    wizard: "Run Setup Wizard Again",
    settings: "Settings",
    quit: "Quit",
    view: "View",
    toggleSidebar: "Toggle Sidebar",
    togglePanel: "Toggle Panel",
    help: "Help",
    openLogs: "Open Logs Folder",
    show: "Show Window",
  },
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Packaged Windows builds: same blank-window workaround as dev (see electron-launch.mjs).
  if (platform === "win32" && process.env.NERVE_ELECTRON_GPU !== "1") {
    app.commandLine.appendSwitch("disable-gpu");
  }
  void main();
}

async function main(): Promise<void> {
  // A deep link on the first launch is handled once the window exists.
  let pendingLink: DeepLink | null = deepLinkFromArgv(process.argv);
  app.on("open-url", (event, url) => {
    event.preventDefault();
    const link = parseDeepLink(url);
    if (link) pendingLink = link;
    if (link && openLink) openLink(link);
  });
  let openLink: ((link: DeepLink) => void) | null = null;

  await app.whenReady();
  hydrateUserApiKeyEnv(process.env);
  const userData = app.getPath("userData");
  const log = createLogger(path.join(userData, "logs"));
  log.info(`Laji desktop ${app.getVersion()} starting (electron ${process.versions.electron}, packaged=${app.isPackaged})`);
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

  const store = new StateStore(path.join(userData, "state.json"), log.child("state"));
  const workbenchPath = path.join(userData, WORKBENCH_DIR_NAME);
  fs.mkdirSync(workbenchPath, { recursive: true });
  store.ensureWorkbench(workbenchPath);
  const demoSeed = maybeAutoSeedWorkbenchDemo(
    workbenchPath,
    path.join(userData, "state.json"),
    log,
    process.env.NERVE_SEED_WORKBENCH_DEMO === "1" || process.env.NERVE_AUTO_WORKBENCH_DEMO === "1",
  );
  if (store.currentWorkspace === null) {
    store.openWorkspace(workbenchPath);
  }
  if (demoSeed) {
    store.setSession(workbenchPath, { selectedSessionRootRunId: demoSeed.selectedSessionRootRunId });
  }
  const secrets = new SecretStore(path.join(userData, "secrets.bin"), safeStorage, log.child("secrets"));
  const devKeys: Record<string, string> = {};
  if (!app.isPackaged) {
    const devKeyPaths = devLocalApiKeyCandidates(APP_ROOT, process.env);
    Object.assign(devKeys, loadDevLocalApiKeys(devKeyPaths, log.child("secrets")));
    for (const [name, value] of Object.entries(devKeys)) {
      if (!process.env[name]?.trim()) process.env[name] = value;
    }
  }
  const files = new WorkspaceFiles();
  const usage = new UsageStore(path.join(userData, "usage.json"), log.child("usage"));
  const mcpConfig = new McpConfigFile(daemonConfigPath());
  const modelConfig = new ModelConfigFile(daemonConfigPath());
  const mcpCustom = new McpCustomStore(mcpCustomStorePath(mcpConfig.file), mcpConfig);
  const skills = new SkillsStore({ appRoot: APP_ROOT, packaged: app.isPackaged });
  const plugins = new PluginStore({ appRoot: APP_ROOT, packaged: app.isPackaged }, mcpCustom);
  const experts = new ExpertsStore();

  const protoRoot = DaemonClient.protoRootFor(APP_ROOT);
  const lajiRoot = path.resolve(APP_ROOT, "..", "..");
  const cursorProxy = new CursorInferenceProxy({
    lajiRoot,
    log: log.child("cursor-proxy"),
  });

  const resolveModelApiKey = (modelId: string): string | null => {
    const fromSecret = secrets.modelApiKey(modelId);
    if (fromSecret?.trim()) return fromSecret.trim();
    const envName = modelApiKeyEnv(modelId);
    return devKeys[envName]?.trim() ?? devKeys[modelId]?.trim() ?? process.env[envName]?.trim() ?? null;
  };

  const syncModelConfig = (): boolean => {
    try {
      const res = modelConfig.syncModels(store.settings.models, resolveModelApiKey);
      if (res.changed) log.info(`model profiles synced (${res.path})`);
      return res.changed;
    } catch (e) {
      log.warn(`model profile sync skipped: ${describeError(e)}`);
      return false;
    }
  };
  const modelConfigChanged = syncModelConfig();

  const ensureCursorInference = async (): Promise<void> => {
    if (!isLocalCursorInferenceHost()) {
      log.info(`remote Cursor inference proxy: ${CURSOR_INFERENCE_BASE_URL}`);
      return;
    }
    const key = resolveCursorApiKey(secrets);
    if (key === null || key.trim() === "") {
      log.warn("Cursor API key missing — AUTO mode needs CURSOR_API_KEY or Cursor Dashboard key");
      return;
    }
    try {
      await cursorProxy.ensureRunning(key, store.currentWorkspace?.path ?? null);
    } catch (e) {
      log.warn(`Cursor inference proxy unavailable: ${describeError(e)}`);
    }
  };

  const daemon = new DesktopDaemon({
    protoRoot,
    sidecar: {
      resourcesBinDir: app.isPackaged
        ? path.join(process.resourcesPath, "bin")
        : devResourcesBinDir(APP_ROOT),
      devReleaseDirs: app.isPackaged ? [] : devReleaseDirs(APP_ROOT),
    },
    settings: () => ({ daemonPath: store.settings.daemonPath, autoStart: store.settings.autoStartDaemon }),
    spawnEnv: () =>
      buildDaemonSpawnEnv(store.settings, secrets, process.env, {
        devKeysPath: app.isPackaged ? undefined : devLocalApiKeyCandidates(APP_ROOT, process.env),
        log: log.child("secrets"),
      }),
    beforeConnect: ensureCursorInference,
    log: log.child("daemon"),
  });

  void (async () => {
    try {
      if (modelConfigChanged) {
        await daemon.restart();
        log.info("daemon restarted after model profile sync");
        return;
      }
      if (await daemon.probe()) {
        await daemon.ensureClient();
        log.info(`daemon connected at ${daemon.connection.socketPath}`);
        return;
      }
      log.info(`daemon not reachable at ${daemon.connection.socketPath}`);
      if (!store.settings.autoStartDaemon) return;
      await daemon.ensureClient();
      log.info("daemon started on launch");
    } catch (e) {
      log.warn(`daemon startup skipped: ${describeError(e)}`);
    }
  })();

  let win: BrowserWindow | null = null;
  const window = () => (win && !win.isDestroyed() ? win : null);

  const sessionSettings = (): SessionSettings => ({
    model: toModelSettings(store.settings),
    defaultMode: store.settings.defaultMode,
    historyLimit: store.settings.historyLimit,
    telemetry: store.settings.telemetry,
    locale: store.settings.locale,
  });

  // The session host and the terminal need to push through the hub, and the hub
  // needs both of them: the reference is filled in as soon as it is constructed.
  let hubRef: IpcHub | null = null;
  const host: SessionHost = {
    post: (msg) => hubRef?.postSession(msg),
    pushDesktop: (ev) => hubRef?.pushDesktop(ev),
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
    confirm: async (message, okLabel) => {
      const options = { type: "warning" as const, buttons: [okLabel, "Cancel"], defaultId: 1, cancelId: 1, message: "Laji", detail: message };
      const w = window();
      const res = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options);
      return res.response === 0;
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
    recordUsage: (entry) => usage.record(entry),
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
      onData: (id, data) => hubRef?.pushDesktop({ type: "terminal:data", id, data }),
      onExit: (id, exitCode) => hubRef?.pushDesktop({ type: "terminal:exit", id, exitCode }),
    },
    log.child("terminal"),
  );
  const updater = new UpdaterService(
    app.isPackaged,
    path.join(process.resourcesPath, "app-update.yml"),
    log.child("updater"),
    (status) => hubRef?.pushDesktop({ type: "updater", status }),
  );

  const appInfo = (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron ?? "",
    platform: process.platform as PlatformName,
    packaged: app.isPackaged,
    userDataDir: userData,
    osUser: os.userInfo().username,
    daemonLauncher: daemon.launcherDisplay(),
    endpointFile: daemon.endpointPaths.endpointFile,
  });

  const labels = () => NATIVE_LABELS[store.settings.locale];
  const iconPath = path.join(APP_ROOT, "build", "icon.png");
  let quitting = false;
  const quit = () => {
    quitting = true;
    app.quit();
  };
  const tray = new TrayController({ iconPath, window, send: (command) => hubRef?.pushDesktop({ type: "command", command }), quit, labels });

  const applySettings = () => {
    tray.setEnabled(store.settings.minimizeToTray);
    tray.refreshMenu();
    installMenu((command) => hubRef?.pushDesktop({ type: "command", command }), () => void shell.openPath(path.join(userData, "logs")), quit, labels());
    const w = window();
    if (w) applyTitleBarOverlay(w, resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors));
  };

  const hub = new IpcHub({
    window,
    daemon,
    cursorProxy,
    ensureCursorInference,
    controller,
    store,
    secrets,
    files,
    terminals,
    updater,
    usage,
    mcpConfig,
    modelConfig,
    syncModelProfiles: syncModelConfig,
    mcpCustom,
    skills,
    plugins,
    experts,
    sessionSettings,
    appInfo,
    onSettingsChanged: applySettings,
    log: log.child("ipc"),
  });
  hubRef = hub;
  hub.install();

  daemon.onChange((state) => {
    hub.postSession({ type: "connection", connection: state });
    if (state.status === "connected") {
      void controller.syncActiveSessionAfterReconnect();
    }
  });
  nativeTheme.on("updated", () => {
    hub.pushDesktop({ type: "systemTheme", dark: nativeTheme.shouldUseDarkColors });
    const w = window();
    if (w) applyTitleBarOverlay(w, resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors));
  });

  installContentSecurityPolicy(DEV_SERVER_URL);
  applySettings();

  win = createMainWindow({
    distDir: DIST_DIR,
    devServerUrl: DEV_SERVER_URL,
    iconPath,
    bounds: store.windowBounds,
    theme: resolveTheme(store.settings.theme, nativeTheme.shouldUseDarkColors),
    onBounds: (b) => store.setWindowBounds(b),
    log: log.child("window"),
  });
  win.on("closed", () => {
    win = null;
  });
  // Minimise-to-tray: hide instead of closing / minimising while the setting is on and the app is not quitting.
  win.on("close", (event) => {
    if (quitting) return;
    if (win && tray.interceptHide(win)) event.preventDefault();
  });
  // `minimize` is not in Electron's typed event map; the untyped listener form is used on purpose.
  (win as unknown as { on(event: "minimize", listener: (event: Electron.Event) => void): void }).on("minimize", (event) => {
    if (win && tray.interceptHide(win)) event.preventDefault();
  });
  win.webContents.on("did-finish-load", () => {
    // Renderer (re)loaded: hand it the remembered workspace so the session controller and sidebar agree.
    const current = store.currentWorkspace;
    if (current) controller.restoreAfterRendererLoad(current.path, current.name);
    hub.pushDesktop({ type: "systemTheme", dark: nativeTheme.shouldUseDarkColors });
    if (pendingLink) {
      const link = pendingLink;
      pendingLink = null;
      openLink?.(link);
    }
  });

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

  app.on("second-instance", (_event, argv) => {
    tray.showWindow();
    const link = deepLinkFromArgv(argv);
    if (link) openLink?.(link);
  });

  if (updater.init()) void updater.check();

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
    controller.dispose();
    terminals.disposeAll();
    tray.dispose();
    store.flush();
    usage.flush();
    await daemon.shutdownIfOwned();
    await cursorProxy.stop();
    daemon.dispose();
  }
}

/**
 * Register `laji://` for this executable. Packaged builds are also
 * registered by the installer (electron-builder `protocols`); in development the
 * registration points at the electron binary with the app path as argument.
 */
function registerProtocol(log: { info(m: string): void; warn(m: string): void }): void {
  const ok = app.isPackaged ? app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME) : app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [path.resolve(process.argv[1] ?? APP_ROOT)]);
  if (ok) log.info(`protocol ${DEEP_LINK_SCHEME}:// registered for this executable`);
  else log.warn(`protocol ${DEEP_LINK_SCHEME}:// could not be registered (another handler or no permission)`);
}
