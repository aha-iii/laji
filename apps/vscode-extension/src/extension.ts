// Extension entry: wires settings → DaemonManager → SessionController → webview,
// registers commands and keeps the status bar in sync with daemon connectivity.

import * as fs from "node:fs";
import * as path from "node:path";

import { buildAgentFocusUrl, buildAgentOpenUrl } from "@laji/bridge-client/agent";
import * as vscode from "vscode";

import { DaemonClient } from "@laji/client-core/daemon/client";
import { GrpcCode, describeError, isGrpcError } from "@laji/client-core/daemon/errors";
import { releaseDirsFor } from "@laji/client-core/daemon/launcher";
import { installEngineWatchdog } from "@laji/client-core/daemon/engine-watchdog";
import { DaemonManager } from "@laji/client-core/daemon/lifecycle";
import type { LifecycleConfig, Logger } from "@laji/client-core/daemon/lifecycle";
import { resolveEndpointFilePath, resolveSocketPath } from "@laji/client-core/daemon/socket";
import { ChatViewProvider, CHAT_VIEW_ID } from "./panel/ChatViewProvider";
import { initWorkbenchRoot, workspaceRoot, workspaceRoots, recordTerminalCommand } from "./panel/context";
import { DiffContentProvider } from "./panel/DiffContentProvider";
import { SessionController } from "./panel/SessionController";
import type { SessionSettings } from "./panel/SessionController";
import { SettingsWebviewPanel, storedSettings } from "./panel/SettingsWebviewPanel";
import { onLocalePublish } from "./locale-sync";
import type { UiMode } from "./shared/model";
import { formatUsd } from "./shared/model";
import type { GetUsageResponseProto, UsageRowProto } from "./shared/protocol";
import { IdeBridgeServer } from "./panel/ideBridge";
import { registerTabCompletion } from "./panel/TabCompletionProvider";
import { IndexStatusBar } from "./status/IndexStatusBar";
import { StatusBar } from "./status/StatusBar";
import {
  applyBundledDefaultSettings,
  buildPackagedSpawnEnv,
  ensureDaemonConfig,
  packagedBinDir,
  packagedStartTimeoutMs,
} from "./packaged-install";
import { readDesktopUserModels } from "@laji/client-core/shared/desktop-user-models";
import { installDesktopSessionSync } from "./session-sync";
import { installDesktopUserModelsSync } from "./desktop-user-models-sync";
import { installDesktopUiPrefsSync } from "./ui-prefs-sync";
import { installSharedSettingsSync } from "./shared-settings-sync";
import { installDesktopThemeSync } from "./theme-sync";
import { installDesktopToolDefaultsSync } from "./tool-defaults-sync";

/** `vscode.Window` is a namespace, not a type — and older `@types/vscode` lacks this event. */
type TerminalShellExecutionEndEvent = {
  terminal: vscode.Terminal;
  execution: { commandLine?: { value?: string } };
  exitCode?: number;
};

const CONTEXT_RUN_ACTIVE = "nerve.runActive";
/** Selection events fire per keystroke; the composer chip only needs the settled range. */
const SELECTION_DEBOUNCE_MS = 150;

/** Open the Agent panel in the Secondary Side Bar (Cursor-style right rail). */
async function revealAgentWorkspace(provider: ChatViewProvider, log: Logger): Promise<void> {
  // `workbench.action.openView` opens the "view" quick pick — it ignores view ids.
  try {
    await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
  } catch (e) {
    log.warn(`focus ${CHAT_VIEW_ID} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  provider.reveal();
}

/** Show Laji Workspace when a folder workspace opens (skip empty windows). */
function scheduleOpenAgentOnStartup(
  context: vscode.ExtensionContext,
  provider: ChatViewProvider,
  log: Logger,
): void {
  const cfg = () => vscode.workspace.getConfiguration("nerve.agent");
  if (!cfg().get<boolean>("openChatOnStartup", true)) return;

  let done = false;
  const tryOpen = async () => {
    if (done) return;
    // Folder workspace or built-in Workbench (empty window) — both are valid agent roots.
    if (!workspaceRoot()) return;
    done = true;
    await revealAgentWorkspace(provider, log);
  };

  void tryOpen();
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void tryOpen();
    }),
  );

  // Workbench may still be restoring layout; retry briefly instead of a fixed 800 ms wait.
  let attempts = 0;
  const retry = setInterval(() => {
    if (done || attempts++ >= 24) {
      clearInterval(retry);
      return;
    }
    void tryOpen();
  }, 125);
  context.subscriptions.push({ dispose: () => clearInterval(retry) });
}
const HISTORY_LIMIT_MIN = 1;
const HISTORY_LIMIT_MAX = 200;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Laji", { log: true });
  const log: Logger = {
    info: (m) => output.info(m),
    warn: (m) => output.warn(m),
    error: (m) => output.error(m),
  };
  context.subscriptions.push(output);

  installDesktopThemeSync(context, log);
  initWorkbenchRoot(context);

  ensureDaemonConfig(log);
  void applyBundledDefaultSettings(context, log);

  const protoRoot = DaemonClient.protoRootFor(context.extensionPath);
  const daemon = new DaemonManager(readLifecycleConfig(protoRoot, log), log);
  const diffs = new DiffContentProvider();
  const ideBridge = new IdeBridgeServer();
  void ideBridge.start();
  const controller = new SessionController(
    daemon,
    diffs,
    log,
    context.workspaceState,
    readSessionSettings(),
    () => ideBridge.url(),
  );
  // 面板文案跟的是 Laji 设置里的 `locale`（与设置页同一个字段），不是 VS Code 的界面语言。
  const provider = new ChatViewProvider(context.extensionUri, controller, log, () => storedSettings(context).locale);
  context.subscriptions.push(onLocalePublish(() => provider.syncLocale()));
  installDesktopSessionSync(context, controller, provider, log);
  installDesktopUiPrefsSync(context, controller, log);
  installDesktopToolDefaultsSync(context, controller, log);
  installSharedSettingsSync(context, log);
  installDesktopUserModelsSync(context, () => controller.updateSettings(readSessionSettings()), log);
  const statusBar = new StatusBar();
  const indexBar = new IndexStatusBar(daemon, log);
  context.subscriptions.push(daemon, diffs, ideBridge, controller, provider, statusBar, indexBar);
  registerTabCompletion(context, daemon);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(CHAT_VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  daemon.on("change", (state) => {
    statusBar.setConnection(state);
    provider.post({ type: "connection", connection: state });
    void indexBar.refresh();
    if (state.status === "connected") {
      void controller.syncActiveSessionAfterReconnect();
    }
  });

  const autoStartDaemon = () => engineSpawnAllowed();
  context.subscriptions.push(
    installEngineWatchdog(daemon, {
      // Code is never the engine owner (Harness 一体). Escape: LAJI_ALLOW_ENGINE_SPAWN=1.
      enabled: packagedBinDir() !== null && autoStartDaemon(),
      log,
    }),
  );
  statusBar.setConnection(daemon.connection);

  context.subscriptions.push(
    controller.onDidChangeActive((active) => {
      statusBar.setRunActive(active);
      void vscode.commands.executeCommand("setContext", CONTEXT_RUN_ACTIVE, active);
      // CreateRun schedules an incremental index pass; a finished run is when its result is visible.
      if (!active) void indexBar.refresh();
    }),
    controller.onDidChangeUsage((usage) => statusBar.setUsage(usage)),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("nerve.agent")) return;
      daemon.updateConfig(readLifecycleConfig(protoRoot, log));
      controller.updateSettings(readSessionSettings());
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      daemon.updateConfig(readLifecycleConfig(protoRoot, log));
      controller.updateSettings(readSessionSettings());
      controller.refreshEditorContext();
      void indexBar.refresh();
    }),
  );

  let selectionTimer: NodeJS.Timeout | null = null;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => controller.refreshEditorContext()),
    vscode.window.onDidChangeTextEditorSelection(() => {
      if (selectionTimer) clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        selectionTimer = null;
        controller.refreshEditorContext();
      }, SELECTION_DEBOUNCE_MS);
    }),
    { dispose: () => selectionTimer && clearTimeout(selectionTimer) },
  );

  const w = vscode.window as typeof vscode.window & {
    onDidEndTerminalShellExecution?: (
      listener: (e: TerminalShellExecutionEndEvent) => unknown,
    ) => vscode.Disposable;
  };
  if (w.onDidEndTerminalShellExecution) {
    context.subscriptions.push(
      w.onDidEndTerminalShellExecution((e: TerminalShellExecutionEndEvent) => {
        recordTerminalCommand(e.terminal.name, e.execution.commandLine?.value ?? "", e.exitCode ?? -1);
      }),
    );
  }

  registerCommands(context, { daemon, controller, provider, indexBar, log, output });
  // 设置入口分三处生效：manifest 贡献点（命令标题、view/title 按钮，只在主进程启动时扫描）、
  // 运行时注册（dist）、webview 消息。三者不同步时表现为「命令能执行但界面里找不到」，
  // 所以激活时各打一行，不必再靠猜。
  log.info(`[settings-entry] manifest=${contributedOpenSettings(context)}`);
  void vscode.commands.getCommands(true).then((all) => {
    const nerve = all.filter((c) => c.startsWith("nerve.")).length;
    log.info(`[settings-entry] registered=${all.includes("nerve.openSettings")} nerveCommands=${nerve}`);
  });
  // 这一项只依赖运行时命令，所以在 manifest 还没生效的那一次会话里也有可点的入口。
  const settingsItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  settingsItem.text = "$(settings-gear)";
  settingsItem.tooltip = "Laji 设置";
  settingsItem.command = "nerve.openSettings";
  settingsItem.show();
  context.subscriptions.push(settingsItem);
  scheduleOpenAgentOnStartup(context, provider, log);

  void bootPackagedEngine(context, daemon, provider, log);
}

const ENGINE_READY_ONCE_KEY = "laji.engineReadyOnce";

/**
 * Code must not own the engine (see `2026-09-22-laji-harness-in-process-design`).
 * Only an explicit env escape hatch allows spawn for harness debugging.
 */
function engineSpawnAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LAJI_SKIP_DAEMON_AUTOSTART === "1") return false;
  if (env.LAJI_ALLOW_ENGINE_SPAWN !== "1") return false;
  return vscode.workspace.getConfiguration("nerve.agent").get<boolean>("autoStartDaemon", false);
}

/** Packaged Code: probe only; never spawn engine (open Laji Agent instead). */
async function bootPackagedEngine(
  context: vscode.ExtensionContext,
  daemon: DaemonManager,
  provider: ChatViewProvider,
  log: Logger,
): Promise<void> {
  const packaged = packagedBinDir() !== null;
  const firstBoot = packaged && !context.globalState.get<boolean>(ENGINE_READY_ONCE_KEY, false);
  if (firstBoot) {
    provider.post({
      type: "connection",
      connection: {
        status: "starting",
        version: null,
        socketPath: daemon.connection.socketPath,
        detail: null,
        disconnectedSinceMs: null,
      },
    });
  }

  const ok = await daemon.probe();
  if (ok) {
    log.info(`engine reachable at ${daemon.connection.socketPath}`);
    if (engineSpawnAllowed()) {
      await daemon.ensureSidecarVersionFresh();
    }
    if (firstBoot) await context.globalState.update(ENGINE_READY_ONCE_KEY, true);
    return;
  }

  log.info(`engine not reachable at ${daemon.connection.socketPath}`);
  if (!engineSpawnAllowed()) {
    log.info("engine auto-start skipped (Code is not the harness owner; open Laji Agent)");
    provider.post({
      type: "connection",
      connection: {
        status: "disconnected",
        version: null,
        socketPath: daemon.connection.socketPath,
        detail: "请先打开 Laji Agent（引擎由 Agent 托管）",
        disconnectedSinceMs: Date.now(),
      },
    });
    return;
  }

  try {
    await daemon.ensureClient();
    await daemon.ensureSidecarVersionFresh();
    if (daemon.connection.status === "connected") {
      await context.globalState.update(ENGINE_READY_ONCE_KEY, true);
    }
  } catch (e) {
    log.warn(`dev engine spawn on activation failed: ${describeError(e)}`);
  }
}

export function deactivate(): void {
  // Disposables registered on the context are released by VS Code.
}

interface CommandDeps {
  daemon: DaemonManager;
  controller: SessionController;
  provider: ChatViewProvider;
  indexBar: IndexStatusBar;
  log: Logger;
  output: vscode.LogOutputChannel;
}

function contributedOpenSettings(context: vscode.ExtensionContext): boolean {
  const contributes = (context.extension.packageJSON as {
    contributes?: { commands?: { command?: string }[] };
  }).contributes;
  return (contributes?.commands ?? []).some((c) => c.command === "nerve.openSettings");
}

function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const { daemon, controller, provider, indexBar, log, output } = deps;
  const register = (id: string, fn: () => Promise<void> | void) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async () => {
        try {
          await fn();
        } catch (e) {
          const text = describeError(e);
          log.error(`${id}: ${text}`);
          void vscode.window.showErrorMessage(`Nerve: ${text}`);
        }
      }),
    );

  register("nerve.openChat", async () => {
    await revealAgentWorkspace(provider, log);
  });

  register("nerve.openSettings", () => {
    SettingsWebviewPanel.show(context, log, daemon);
  });

  register("nerve.openAgentWindow", async () => {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) {
      void vscode.window.showWarningMessage("Laji: 请先打开文件夹。");
      return;
    }
    const url = buildAgentFocusUrl(folder);
    const ok = await vscode.env.openExternal(vscode.Uri.parse(url));
    if (!ok) {
      void vscode.window.showWarningMessage(
        "Laji: 无法唤起 Agent 窗口。请安装 Laji Agent，或在本机注册 laji-agent:// 协议。",
      );
    }
  });

  register("nerve.openAgentWindowNew", async () => {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) {
      void vscode.window.showWarningMessage("Laji: 请先打开文件夹。");
      return;
    }
    const url = buildAgentOpenUrl(folder);
    const ok = await vscode.env.openExternal(vscode.Uri.parse(url));
    if (!ok) {
      void vscode.window.showWarningMessage(
        "Laji: 无法打开新的 Agent 窗口。请安装 Laji Agent。",
      );
    }
  });

  register("nerve.newSession", () => {
    controller.newSession();
  });

  register("nerve.showHistory", async () => {
    await revealAgentWorkspace(provider, log);
    await controller.sendHistory();
  });

  register("nerve.cancelRun", async () => {
    const runId = controller.activeRunId;
    if (!runId) {
      void vscode.window.showInformationMessage("Nerve: no run in progress.");
      return;
    }
    await controller.cancel(runId);
  });

  register("nerve.restartDaemon", async () => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Nerve: restarting daemon…" },
      async () => {
        await daemon.restart();
      },
    );
    void vscode.window.showInformationMessage(`Nerve: daemon ${daemon.connection.version ?? ""} is running.`);
  });

  register("nerve.showTools", async () => {
    const client = await daemon.ensureClient();
    const res = await client.listTools();
    output.appendLine("");
    output.appendLine(`# Tools (${res.tools.length})`);
    output.appendLine(`${"TOOL".padEnd(40)} ${"KIND".padEnd(10)} DESCRIPTION`);
    for (const t of res.tools) {
      output.appendLine(`${t.name.padEnd(40)} ${kindLabel(t.kind).padEnd(10)} ${t.description}`);
    }
    if (res.mcp_servers.length > 0) {
      output.appendLine("");
      output.appendLine(`# MCP servers (${res.mcp_servers.length})`);
      for (const s of res.mcp_servers) {
        output.appendLine(
          s.error
            ? `${s.name.padEnd(20)} failed     ${s.error}`
            : `${s.name.padEnd(20)} online     ${String(s.tool_count).padEnd(4)} ${s.remote_name} ${s.remote_version}`,
        );
      }
    }
    output.show(true);
  });

  register("nerve.showOutput", () => {
    output.show(true);
  });

  // Usage: the daemon's usage table (GetUsage) by day and by model; a daemon
  // without the RPC still gets the current conversation's totals.
  register("nerve.showUsage", async () => {
    const usage = controller.usage;
    output.appendLine("");
    output.appendLine("# Usage");
    output.appendLine(
      usage.runs === 0
        ? "This conversation: no run reported metrics yet."
        : `This conversation: ${usage.inputTokens} in / ${usage.outputTokens} out tokens, ${usage.runs} run(s)` +
            (usage.cacheReadTokens > 0 ? `, ${usage.cacheReadTokens} from prompt cache` : "") +
            (usage.costUsdMicros > 0 ? `, estimated ${formatUsd(usage.costUsdMicros)}` : ""),
    );
    const client = await daemon.ensureClient();
    const root = workspaceRoots()[0] ?? "";
    for (const groupBy of ["USAGE_GROUP_BY_DAY", "USAGE_GROUP_BY_MODEL"] as const) {
      let res: GetUsageResponseProto;
      try {
        res = await client.getUsage({ workspace_root: root, since_ms: 0, until_ms: 0, group_by: groupBy });
      } catch (e) {
        if (isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED) {
          output.appendLine("Daemon usage table: not available (this daemon has no GetUsage RPC; upgrade laji).");
          break;
        }
        throw e;
      }
      output.appendLine("");
      output.appendLine(`## ${groupBy === "USAGE_GROUP_BY_DAY" ? "By day" : "By model"}${root === "" ? "" : ` (${root})`}`);
      output.appendLine(`${"KEY".padEnd(36)} ${"IN".padStart(10)} ${"OUT".padStart(10)} ${"CACHE".padStart(8)} ${"CALLS".padStart(6)} ${"RUNS".padStart(5)} ${"COST".padStart(10)}`);
      for (const row of res.rows ?? []) output.appendLine(usageLine(row));
      if (res.totals) output.appendLine(usageLine({ ...res.totals, key: "total" }));
    }
    output.show(true);
  });

  register("nerve.rebuildIndex", async () => {
    await indexBar.rebuild();
  });

  register("nerve.refreshIndexStatus", async () => {
    await indexBar.refresh();
  });

  register("nerve.inlineEdit", async () => {
    await revealAgentWorkspace(provider, log);
    const instruction = await vscode.window.showInputBox({
      title: "Nerve: Inline Edit",
      prompt: "Describe the change for the current selection",
      placeHolder: "e.g. add null check, rename to fetchUser",
    });
    if (!instruction?.trim()) return;
    await controller.inlineEdit(instruction.trim());
  });

  register("nerve.reconnect", async () => {
    const ok = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Laji: 正在连接引擎…" },
      () => daemon.recoverConnection(),
    );
    if (!ok) {
      void vscode.window.showWarningMessage(
        `Laji: ${daemon.connection.detail ?? "引擎未就绪。请先打开 Laji Agent。"}`,
      );
    }
  });

  register("nerve.toggleFloatToolRail", async () => {
    await revealAgentWorkspace(provider, log);
    provider.post({ type: "toggleFloatToolRail" });
  });
}

function usageLine(row: UsageRowProto): string {
  const key = row.key === "" ? `${row.provider}/${row.model_id}` : row.key;
  return (
    `${key.padEnd(36)} ${String(row.input_tokens).padStart(10)} ${String(row.output_tokens).padStart(10)} ` +
    `${String(row.cache_read_tokens).padStart(8)} ${String(row.calls).padStart(6)} ${String(row.runs).padStart(5)} ${formatUsd(Number(row.cost_usd_micros)).padStart(10)}`
  );
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "TOOL_KIND_READ_ONLY":
      return "read_only";
    case "TOOL_KIND_WRITE":
      return "write";
    case "TOOL_KIND_EXECUTE":
      return "execute";
    default:
      return "?";
  }
}

function readLifecycleConfig(protoRoot: string, log: Logger): LifecycleConfig {
  const cfg = vscode.workspace.getConfiguration("nerve.agent");
  const env = process.env;
  const configuredDaemon = cfg.get<string>("daemonPath", "").trim();
  const envDaemon = env.LAJI_DAEMON_PATH?.trim() ?? "";
  const endpointOverride =
    cfg.get<string>("endpointFile", "").trim() || env.LAJI_ENDPOINT_FILE?.trim() || "";
  const roots = [...workspaceRoots()];
  const devRepo = env.LAJI_DEV_REPO?.trim();
  if (devRepo) roots.push(devRepo);
  const extraDirs = releaseDirsFor(roots);
  const packagedBin = packagedBinDir();
  const sidecarBin = env.LAJI_SIDECAR_BIN?.trim() || packagedBin || "";
  if (sidecarBin && fs.existsSync(sidecarBin)) {
    extraDirs.unshift(sidecarBin);
  }
  let daemonPath = configuredDaemon || envDaemon;
  if (!daemonPath && packagedBin) {
    const lajiExe = path.join(packagedBin, "laji.exe");
    if (fs.existsSync(lajiExe)) daemonPath = lajiExe;
  }
  if (daemonPath) {
    const dir = path.dirname(daemonPath);
    if (dir && !extraDirs.includes(dir)) extraDirs.unshift(dir);
  }
  const spawnEnv = buildPackagedSpawnEnv(log);
  const startTimeoutMs = packagedStartTimeoutMs();
  return {
    endpointFile: resolveEndpointFilePath(endpointOverride || undefined),
    legacySocketPath: resolveSocketPath(cfg.get<string>("socketPath", "")),
    protoRoot,
    daemonPath,
    extraBinaryDirs: extraDirs,
    autoStart: engineSpawnAllowed(env),
    ...(Object.keys(spawnEnv).length > 0 ? { spawnEnv } : {}),
    ...(startTimeoutMs !== undefined ? { startTimeoutMs } : {}),
  };
}

function readSessionSettings(): SessionSettings {
  const cfg = vscode.workspace.getConfiguration("nerve.agent");
  const mode = cfg.get<string>("defaultApprovalMode", "auto");
  const defaultMode: UiMode =
    mode === "auto" || mode === "plan" || mode === "readonly" || mode === "debug" ? mode : "auto";
  const presets = cfg.get<unknown>("model.presets", []);
  // 用户模型 / 被禁用的 daemon profile 属于 Agent 的 settings；两边的 picker 共用
  // `mergeModelOptions`，缺了这两个字段 Code 就会把「自定义模型」渲染成空（见
  // `@laji/client-core/shared/desktop-user-models`）。
  const desktopModels = readDesktopUserModels();
  return {
    model: {
      provider: cfg.get<string>("model.provider", ""),
      modelId: cfg.get<string>("model.id", ""),
      baseUrl: cfg.get<string>("model.baseUrl", ""),
      presets: Array.isArray(presets) ? presets.filter((p): p is string => typeof p === "string") : [],
      userModels: desktopModels.models,
      disabledDaemonProfiles: desktopModels.disabledDaemonProfiles,
    },
    defaultMode,
    includeOpenFiles: cfg.get<boolean>("includeOpenFiles", false),
    historyLimit: Math.min(HISTORY_LIMIT_MAX, Math.max(HISTORY_LIMIT_MIN, cfg.get<number>("historyLimit", 100))),
  };
}
