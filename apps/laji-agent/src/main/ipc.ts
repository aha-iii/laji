// IPC surface of the main process. Every request is validated
// (`decodeInvokeRequest`) and must come from the main frame of our own window;
// handlers are a typed table so adding a method to `DesktopInvokeMap` without an
// implementation is a compile error.

import { app, dialog, ipcMain, shell, webContents } from "electron";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  clearCuApprovals,
  getDesktopPermissionsStatus,
  listCuApprovals,
  permissionDragTarget,
  relaunchForDesktopPermissions,
  removeCuApproval,
  requestDesktopPermission,
  setCuApproval,
  startPermissionDrag,
  warmPermissionDragIcon,
} from "./desktop-permissions";
import { openPathInBrowser } from "./open-in-browser";
import { ChatWebPreview } from "./chat-web-preview";
import { daemonConfigPath } from "./mcp-config-file";
import { openSnippet } from "./snippet-open";
import { bindSessionWorktree, canCreateSessionWorktree, createSessionWorktree, removeSessionWorktree, resolveSessionWorktree } from "./session-worktree";
import { parseScheduledJobsFile } from "../shared/scheduled-jobs";
import { reconcileScheduledJobFires } from "./scheduled-jobs-reconcile";

import type { DaemonClient } from "@laji/client-core/daemon/client";
import { GrpcCode, describeError, isDaemonTransportFailure, isGrpcError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { desktopThemeSyncEnvVars } from "@laji/client-core/shared/desktop-theme-sync";
import { replaceWorkspaceTaskTitlesInFile, writeDesktopTaskTitle } from "@laji/client-core/shared/desktop-task-titles";
import { decodeWebviewMessage } from "@laji/client-core/shared/messages";
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { IndexStatusResponseProto, UsageRowProto } from "@laji/client-core/shared/protocol";

import type {
  DesktopEvent,
  DesktopInvokeMap,
  IndexView,
  InvokeMethod,
  InvokeParams,
  InvokeResponse,
  InvokeResult,
  MemoryView,
  McpListView,
  StudioProjectPackResult,
  WorkspaceState,
} from "../shared/desktop-messages";
import { IPC_CHANNELS, decodeInvokeRequest } from "../shared/desktop-messages";
import type { WebBridgeFrame } from "../shared/web-bridge";
import {
  filterDismissedTasks,
  mergeRunListEntries,
  missingSessionRootIds,
  resolveWorkspaceSessionPath,
  sameWorkspace,
  sessionTaskKey,
  toRunListEntry,
} from "../shared/run-list";
import type { RunListEntry } from "../shared/run-list";
import { normalizeSettings, settingsRequireDaemonConfigReload, settingsRequireDaemonPathRestart, settingsRequireRuntimeRestart } from "../shared/settings";
import type { DesktopSettings } from "../shared/settings";
import { deleteSkinPack, installSkinPack, listSkinPacks, readSkinBackground, readSkinCss, readSkinPreview, skinPacksRoot, syncPackSkinRegistry as syncPackSkinRegistryFor } from "./skin-packs";
import {
  deleteUserWallpaper,
  importUserWallpapers,
  listUserWallpapers,
  readUserWallpaper,
} from "./skin-wallpapers";
import { subagentRuntimeBudget } from "../shared/runtime-config";
import { writeContextBudget, writeMemoryInduction, writeRuntimeBudget, writeHintsSection } from "./runtime-config-file";
import { applyDaemonConfigReload, applyDaemonConfigReloadSafe } from "./daemon-config-reload";
import { pushDaemonModelKey } from "./daemon-model-keys";
import {
  agentVisibleWorkspaces,
  isAgentVisibleSpacePath,
  migrateTaskToolSelection,
  patchTaskToolSelection,
  removeTaskArchived,
  removeTaskPinned,
  removeTaskToolSelection,
  removeTaskTitle,
  setTaskArchived,
  setTaskPinned,
  setTaskTitle,
  workspaceName,
  WORKBENCH_DIR_NAME,
  workspaceToolDefaults,
} from "../shared/state";
import { PET_SPACE_DIR_NAME, STUDIO_SPACE_DIR_NAME } from "../shared/user-data-layout";
import { buildWorkbenchDemoRunList } from "../shared/workbench-demo";
import { studioGenerate } from "./studio-generate";
import { concatShots } from "./studio-concat";
import { ttsToWorkspace } from "./studio-tts-comfy";
import { framesFor } from "./studio-generate-mlx";
import { drawKeyframes } from "./studio-keyframes";
import { reframeShot } from "./studio-reframe";
import { importCastPack } from "./cast-pack";
import { importProjectPack } from "./project-pack";
import { StudioQueue } from "./studio-queue";
/** 正在跑的创造模式生成：jobId → 取消闸门。界面上的「停止」按这个找。 */
const studioJobs = new Map<string, AbortController>();

/** 包没导成、或者用户取消：回一份空结果，让界面只有一条处理分支。 */
function emptyProjectPack(canceled: boolean): StudioProjectPackResult {
  return {
    canceled,
    script: [],
    cover: null,
    castSheet: null,
    roles: [],
    scenes: [],
    props: [],
    style: "",
    styleLabel: "",
    genre: "",
    negative: "",
    warnings: [],
  };
}

/** 这个路径像不像一个项目包：zip，或者一个目录（文件夹直接读，不用先打包）。 */
function isPackSource(p: string): boolean {
  if (/\.zip$/i.test(p)) return true;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 解一个项目包（zip 或目录）：产物写进 `素材/<名称-id>/`，返回值给渲染层去落槽位。 */
async function runProjectPack(
  workspace: string,
  source: string,
  log: { info(message: string): void; error(message: string): void },
  dramaDir?: string,
): Promise<StudioProjectPackResult> {
  try {
    const packed = await importProjectPack(workspace, source, dramaDir);
    log.info(`studio:importProjectPack: ${packed.roles.length} roles, ${packed.script.length} scripts, ${packed.warnings.length} warnings`);
    return { canceled: false, ...packed };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log.error(`studio:importProjectPack failed: ${error}`);
    return { ...emptyProjectPack(false), error };
  }
}
import { importStudioMedia, importStudioBlobs, listStudioAssets, studioUploadFilters } from "./studio-media";
import { isWorkbenchDemoEnabled } from "./workbench-demo-seed";
import type { UsageReport, UsageRowView } from "../shared/usage";
import { emptyRow } from "../shared/usage";
import type { DesktopDaemon } from "./daemon";
import type { WorkspaceFiles } from "./files";
import { readClipboardImage } from "./clipboard-image";
import type { McpConfigFile } from "./mcp-config-file";
import type { ModelConfigFile } from "./model-config-file";
import { McpCustomStore } from "./mcp-custom-store";
import type { SkillsStore } from "./skills-store";
import type { PluginAppsSupervisor } from "./plugin-apps";
import type { PluginStore } from "./plugin-store";
import type { ExpertsStore } from "./experts-store";
import { probeModelProvider } from "./model-probe";
import type { SecretStore } from "./secrets";

/** 主进程侧包注册表同步：normalizeSettings 依赖它放行/拦截包皮肤 id。 */
function syncPackSkinRegistry(packs?: ReturnType<typeof listSkinPacks>): void {
  syncPackSkinRegistryFor(app.getPath("userData"), packs);
}
import { resolveDaemonApiKey } from "./secrets";
import type { DesktopSessionController, ReaderId, SessionSettings } from "./session";
import { PRIMARY_READER } from "./session";
import { readStudioModels, writeStudioModels } from "./studio-models-file";
import { readWorkbenchModels, writeWorkbenchModels } from "./workbench-models-file";
import { workbenchModelById, selectedModelOf } from "../shared/workbench-models";
import { studioChat } from "./studio-chat";
import { readStudioResults, recordStudioResult, type StudioResultRecord } from "./studio-results";
import type { StateStore } from "./state-store";
import type { TerminalManager } from "./terminal";
import type { AnnouncementService } from "./announcements";
import type { UpdaterService } from "./updater";
import type { UsageStore } from "./usage-store";
import type { EditorWindowManager } from "./editor-windows";
import {
  gitBranchCreate,
  gitBranchDelete,
  gitBranchInfo,
  gitCherryPick,
  gitCheckoutBranch,
  gitCheckoutForce,
  gitCheckoutSmart,
  gitCompareRefs,
  gitCheckoutTag,
  gitCommit,
  gitCommitFileDiff,
  gitCommitMessages,
  gitCreatePatch,
  gitDeleteFiles,
  gitDiffPatch,
  gitDropCommit,
  gitAddFiles,
  gitIgnoreAdd,
  gitLogSummary,
  gitMerge,
  gitMessageHistory,
  gitPull,
  gitPullBranch,
  gitPush,
  gitPushPreview,
  gitPushTo,
  gitRebaseOnto,
  gitMarkResolved,
  gitResetMixed,
  gitResolveConflict,
  gitConflictFileVersions,
  gitConflictSource,
  gitWriteConflictResolution,
  gitRollbackFiles,
  gitRevert,
  gitSquashCommit,
  gitRewordCommit,
  gitSquashUndoInfo,
  gitUndoSquash,
  gitStatusSummary,
  gitUnmergedFiles,
  gitTagCreate,
  gitWorktreeDiff,
} from "./git-diff";
import { GIT_READ_TTL, cachedGitRead, gitReadKey, invalidateGitCache } from "./git-cache";
import { gitBinary } from "./git-binary";
import { desktopSessionSyncEnvVars } from "@laji/client-core/shared/desktop-session-sync";
import { publishDesktopSessionSync } from "./publish-desktop-session";
import { publishDesktopThemeSync } from "./publish-desktop-theme";
import { publishDesktopUiPrefs } from "./publish-desktop-ui-prefs";
import { publishSharedSettings } from "./publish-shared-settings";
import {
  globalMemoryPath,
  globalUserRulesDefaultFile,
  globalUserRulesDir,
  workspaceUserRulesDefaultFile,
  workspaceUserRulesDir,
} from "./laji-paths";
import { USER_RULES_MD_TEMPLATE } from "./user-rules-template";
import { listExpertTemplates, zipExpertTemplates } from "./expert-templates";
import { zipSkillTemplates } from "./skill-templates";
import { readMemoryOps } from "./memory-ops-read";
import { toMemoryOpRows } from "@laji/client-core/shared/memory-ops-log";
import { readModelInteractions } from "./model-interactions-read";
import { readMemoryInjectionInfo } from "./memory-config-read";
import { listSessionSummaries, stateDbPath } from "./memory-session-read";
import { developerFeaturesEnabled, isPackagedInstall } from "./runtime-mode";
import { devResourcesBinDir } from "./sidecar";
import {
  buildVscodeDaemonLaunchEnv,
  describeMissingCodeInstall,
  isVscodeWorkbenchAvailable,
  launchAgentVscodeWorkbench,
  resolveEditorWorkbenchMode,
} from "./vscode-workbench";

/** Cap for the `@` picker results; the popover shows a scrollable subset anyway. */
const FILE_SEARCH_MAX = 200;

/** Max GetRun lookups per sidebar refresh when ListRuns dropped session roots. */
const SIDEBAR_ROOT_HYDRATE_MAX = 24;

async function listRunsForSidebar(client: DaemonClient, dismissed: ReadonlySet<string>): Promise<RunListEntry[]> {
  // `by_session` + `limit = 0` = **不设窗口**：每个工作区的全部会话。侧栏是列表页，
  // 不能有「更早的会话根本取不回来」这种状态——曾经按 `historyLimit` 取「每个工作区最新 N 个」，
  // 超出 N 的会话（含置顶的）在侧栏里直接消失，而「更多会话」只在已取回的那 N 条里翻页。
  const raw = await client.listRuns(0, false, true);
  let entries = filterDismissedTasks(raw.map(toRunListEntry), dismissed);
  const missing = missingSessionRootIds(entries).slice(0, SIDEBAR_ROOT_HYDRATE_MAX);
  if (missing.length === 0) return entries;
  const fetched = await Promise.all(
    missing.map(async (runId) => {
      try {
        return await client.getRun(runId);
      } catch {
        return null;
      }
    }),
  );
  const extra = fetched.filter((r): r is NonNullable<typeof r> => r !== null).map(toRunListEntry);
  if (extra.length > 0) entries = mergeRunListEntries(entries, extra);
  return entries;
}

function isEnoent(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as NodeJS.ErrnoException).code === "ENOENT";
}

function readMemoryFileOptional(filePath: string): string | null {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return text.trim() === "" ? null : text;
  } catch (e) {
    if (isEnoent(e)) return null;
    throw e;
  }
}

function memoryShow(workspace?: string, excludeSessionRoot?: string): MemoryView {
  const ws = workspace?.trim() || "";
  const projectRoot = ws !== "" ? path.resolve(ws) : null;
  const projectPath =
    projectRoot != null ? path.join(projectRoot, ".laji", "memory.md") : null;
  const globalPath = globalMemoryPath();
  const injection = readMemoryInjectionInfo();
  const sections: MemoryView["sections"] = [];
  if (projectPath) {
    sections.push({
      id: "project",
      path: projectPath,
      text: readMemoryFileOptional(projectPath),
    });
  }
  sections.push({
    id: "global",
    path: globalPath,
    text: readMemoryFileOptional(globalPath),
  });
  const sessionSummaries =
    projectRoot != null && injection.sessionMemoryTokens > 0
      ? listSessionSummaries(
          projectRoot,
          injection.sessionMemoryMaxSessions,
          excludeSessionRoot,
        )
      : [];
  const db = stateDbPath();
  // 记忆面板的「为什么」：当前 session 的记忆操作审计（recall / inject / 拒绝 / 归纳）。
  // `excludeSessionRoot` 就是当前 session 的根 Run，正好是审计文件的主键。
  const opsLoaded = excludeSessionRoot?.trim()
    ? readMemoryOps(excludeSessionRoot.trim())
    : null;
  return {
    sections,
    sessionSummaries,
    stateDbPath: fs.existsSync(db) ? db : null,
    injection,
    ops: opsLoaded ? toMemoryOpRows(opsLoaded.records) : [],
    opsPath: opsLoaded?.available ? opsLoaded.path : null,
  };
}

async function openMarkdownInEditor(filePath: string, allowDb = false): Promise<boolean> {
  const p = path.resolve(filePath.trim());
  const lower = p.toLowerCase();
  if (!lower.endsWith(".md") && !(allowDb && lower.endsWith(".db"))) {
    throw new Error("open only supports .md" + (allowDb ? " and state.db" : ""));
  }
  const parent = path.dirname(p);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  if (!fs.existsSync(p)) fs.writeFileSync(p, "", "utf8");
  const err = await shell.openPath(p);
  if (err !== "") throw new Error(err);
  return true;
}

async function memoryOpen(filePath: string): Promise<boolean> {
  return openMarkdownInEditor(filePath, true);
}

/** Proto (`snake_case`) → renderer shape for the three memory mutations. */
function toMemoryWriteResult(r: {
  ok?: boolean;
  outcome?: string;
  entry_id?: string;
  reason?: string;
}): import("../shared/desktop-messages").MemoryWriteResult {
  return {
    ok: Boolean(r.ok),
    outcome: r.outcome ?? "",
    entryId: r.entry_id ?? "",
    reason: r.reason ?? "",
  };
}

async function userRulesOpen(filePath: string): Promise<boolean> {
  const p = path.resolve(filePath.trim());
  if (!p.toLowerCase().endsWith(".md")) {
    throw new Error("userRules:open only supports .md");
  }
  const parent = path.dirname(p);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  if (!fs.existsSync(p)) {
    const seed =
      path.basename(p).toLowerCase() === "user.md" ? USER_RULES_MD_TEMPLATE : "# 个人输出约束\n";
    fs.writeFileSync(p, seed, "utf8");
  }
  return openMarkdownInEditor(p);
}

function listUserRulesDir(dir: string): import("../shared/desktop-messages").UserRulesFileEntry[] {
  if (!fs.existsSync(dir)) return [];
  const names = fs
    .readdirSync(dir)
    .filter((n) => /\.(md|mdc)$/i.test(n))
    .sort();
  return names.map((name) => {
    const filePath = path.join(dir, name);
    return { name, path: filePath, text: readMemoryFileOptional(filePath) };
  });
}

function userRulesShow(workspace?: string): import("../shared/desktop-messages").UserRulesView {
  const ws = workspace?.trim() || "";
  const projectRoot = ws !== "" ? path.resolve(ws) : null;
  const sections: import("../shared/desktop-messages").UserRulesView["sections"] = [];
  if (projectRoot != null) {
    const dir = workspaceUserRulesDir(projectRoot);
    sections.push({
      id: "workspace",
      dir,
      defaultFile: workspaceUserRulesDefaultFile(projectRoot),
      files: listUserRulesDir(dir),
    });
  }
  const dir = globalUserRulesDir();
  sections.push({
    id: "global",
    dir,
    defaultFile: globalUserRulesDefaultFile(),
    files: listUserRulesDir(dir),
  });
  return { sections };
}

export interface IpcDeps {
  window: () => BrowserWindow | null;
  daemon: DesktopDaemon;
  controller: DesktopSessionController;
  store: StateStore;
  secrets: SecretStore;
  files: WorkspaceFiles;
  terminals: TerminalManager;
  updater: UpdaterService;
  /** 官方公告（静态 JSON，与更新源同域名）。 */
  announcements: AnnouncementService;
  usage: UsageStore;
  scheduledJobs: import("./scheduled-jobs-store").ScheduledJobsStore;
  mcpConfig: McpConfigFile;
  modelConfig: ModelConfigFile;
  /** Sync managed model block (includes api_key from secrets / dev file). */
  syncModelProfiles: () => boolean;
  /**
   * Whether a model's key is resolvable — encrypted store, bundled internal-test keys, or
   * the environment. Mirrors what the daemon is actually given, so the model cards stop
   * reporting "not configured" for a key that only arrives baked into the installer.
   */
  modelKeyPresent: (modelId: string) => boolean;
  /** Sync managed network-security keys into `[permissions]` (confirm toggle + domain allowlist). */
  syncSecurityPolicy: () => boolean;
  mcpCustom: McpCustomStore;
  skills: SkillsStore;
  plugins: PluginStore;
  /** 插件 `[[contributions.apps]]` 的长驻进程托管（桌宠/托盘/本地服务）。 */
  pluginApps: PluginAppsSupervisor;
  /** 每次拉起插件程序前重算一次 `${env:LAJI_PET_EXE}`（刚装好/刚启用的插件自带 `bin/` 才落地）。 */
  refreshPetExe?: () => void;
  experts: ExpertsStore;
  sessionSettings: () => SessionSettings;
  appInfo: () => DesktopInvokeMap["app:info"]["result"];
  /** Settings were saved: apply side effects outside the store (tray, session, daemon). */
  onSettingsChanged: () => void;
  /** Renderer-reported theme: re-tint the native window chrome (`titleBarOverlay`). */
  applyChromeTheme: (theme: "light" | "dark", dimmed?: boolean, workbenchSkin?: string, accent?: string, chromeColor?: string) => void;
  /** 渲染层已把皮肤应用到首帧（`ui:ready`）：主窗口可以显示了。 */
  onUiReady?: () => void;
  editorWindows: EditorWindowManager;
  /** Open (or focus) the standalone Zaomeng AI client window. */
  openZaomeng: () => void;
  /** True when the sender belongs to the open Zaomeng standalone window. */
  isZaomengTrusted?: (sender: WebContents) => boolean;
  /** `apps/laji-agent` root (dev mirror or packaged asar parent). */
  appRoot: string;
  log: Logger;
  /** Global screenshot overlay (Ctrl+Alt+S). */
  startSnip: () => Promise<void>;
  /**
   * 用户真的提交了一条文字（Composer 发送 / 新建任务）。旁路给桌宠联动：
   * 主进程就地认出「打开 X」，桌宠才能在她开口的同时起步，不必等一轮模型。
   * 只读一次文本、不落盘，抛错也不阻断会话投递。
   */
  onUserPrompt?: (text: string) => void;
}

export interface IpcInstallOptions {
  editorTrusted(sender: WebContents): boolean;
  editorInvoke(event: IpcMainInvokeEvent, raw: unknown): Promise<InvokeResponse<unknown>>;
}

type Handlers = { [M in InvokeMethod]: (params: InvokeParams<M>) => Promise<InvokeResult<M>> | InvokeResult<M> };

function workspacePathKey(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

/** AbortControllers for task-bar cancellable git mutations, keyed by `params.taskId`. */
const gitTaskAborts = new Map<string, AbortController>();

/** One native directory dialog at a time: a second `workspace:pick` while the first is
 *  still open returns `canceled` immediately on Windows, which reads as "the dialog
 *  flashed and vanished". */
let workspacePickInFlight = false;

/**
 * Run a long git mutation under an optional AbortController so the bottom task
 * bar's ✕ (`git:cancelTask`) can terminate the git child process. Without a
 * `taskId` the call behaves exactly as before.
 */
async function withGitTask<T>(taskId: string | undefined, run: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (taskId === undefined || taskId === "") return run();
  const controller = new AbortController();
  gitTaskAborts.set(taskId, controller);
  try {
    return await run(controller.signal);
  } finally {
    gitTaskAborts.delete(taskId);
  }
}

/** Git channels that move the index, the refs or the work tree. Their results are
 *  never cached, and completing one drops every cached snapshot so the reload the
 *  renderer fires right after (`notifyGitChanged`) cannot read a pre-write answer. */
const GIT_WRITE_METHODS: ReadonlySet<string> = new Set([
  "git:commit",
  "git:push",
  "git:pull",
  "git:pushTo",
  "git:rollbackFiles",
  "git:deleteFiles",
  "git:addFiles",
  "git:ignoreAdd",
  "git:checkout",
  "git:checkoutForce",
  "git:checkoutSmart",
  "git:checkoutTag",
  "git:branchCreate",
  "git:branchDelete",
  "git:tagCreate",
  "git:cherryPick",
  "git:revert",
  "git:merge",
  "git:resetMixed",
  "git:dropCommit",
  "git:squashCommit",
  "git:rewordCommit",
  "git:undoSquash",
  "git:rebaseOnto",
  "git:pullBranch",
  "git:resolveConflict",
  "git:markResolved",
  "git:writeConflictResolution",
  "git:createPatch",
  "git:diffPatch",
]);

/** Workspace writes move `git status` just as much as a git command does: an editor
 *  save, a pasted image or a new file must not be hidden behind a warm snapshot. */
const FILE_WRITE_METHODS: ReadonlySet<string> = new Set([
  "files:write",
  "files:create",
  "files:savePaste",
  "files:saveClipboardImage",
  "files:finishPasteUpload",
  "files:abortPasteUpload",
]);

export class IpcHub {
  private readonly handlers: Handlers;
  private readonly webPreview = new ChatWebPreview((event) => this.pushDesktop(event));
  private readonly webListeners = new Set<(frame: WebBridgeFrame) => void>();
  /** WebContents ids already wired for `found-in-page` (page-in-file find). */
  private readonly findListenerAttached = new Set<number>();
  private editorTrusted: ((sender: WebContents) => boolean) | null = null;
  /** External laji-vscode launches; close events are not observable — cleared on app quit. */
  private readonly externalEditorWorkspaces = new Map<string, string>();
  private readonly editorOpenInflight = new Map<string, Promise<void>>();
  private readonly sessionObservers = new Set<(msg: HostToWebview) => void>();
  /** 工作区变了就换一份队列：队列文件跟着工作区走，不跨项目串任务。 */
  private studioQueueCache: { ws: string; queue: Promise<StudioQueue> } | null = null;

  constructor(private readonly deps: IpcDeps) {
    this.handlers = this.buildHandlers();
    // 启动即同步一次包注册表：settings:get 的 normalizeSettings 要靠它放行包皮肤 id，
    // 不能等 renderer 首次 skins:list（那之前设置归一化会把包 id 打回 default）。
    syncPackSkinRegistry();
  }

  install(opts?: IpcInstallOptions): void {
    this.editorTrusted = opts?.editorTrusted ?? null;
    // One line per launch: which executable every git call runs. `git` on PATH is
    // the Git for Windows launcher and costs twice the process creation (see
    // git-binary.ts), so a regression here shows up as "panels are slow again".
    this.deps.log.info(`[git] binary: ${gitBinary()}`);
    // 权限清单里的「拖我进系统设置」要的就是包的图标，提前取好，拖拽时才不用等 Promise。
    void warmPermissionDragIcon();
    ipcMain.handle(IPC_CHANNELS.invoke, (event, raw: unknown) => {
      if (this.trusted(event.sender)) return this.dispatchInvoke(raw);
      if (this.editorTrusted?.(event.sender)) return opts!.editorInvoke(event, raw);
      this.deps.log.warn(`ipc request from an unexpected sender (${event.sender.id}) rejected`);
      return Promise.resolve({ ok: false, error: "untrusted sender" } satisfies InvokeResponse<unknown>);
    });
    ipcMain.on(IPC_CHANNELS.sessionPost, (event, raw: unknown) => {
      if (this.isSessionSenderTrusted(event.sender)) {
        this.onSessionPost(event, raw);
      }
    });    // IDEA's refresh trigger: the change list is recomputed when the frame regains
    // focus, because an external editor / terminal / fetch may have moved the tree
    // while the app sat in the background. Drop the snapshots, then re-warm them so
    // the panel the user is about to open reads memory instead of a fresh spawn.
    app.on("browser-window-focus", () => {
      invalidateGitCache();
      this.prewarmGit();
    });
  }

  /** Push a session protocol message to the Agent and Editor renderers, and any browser tabs. */
  postSession(msg: HostToWebview): void {
    for (const listener of this.sessionObservers) {
      try {
        listener(msg);
      } catch (err) {
        // 观察者只做旁路（桌宠联动），出错不得阻断真正的投递。
        this.deps.log.warn(`session observer failed on ${msg.type}: ${String(err)}`);
      }
    }
    this.deps.window()?.webContents.send(IPC_CHANNELS.sessionEvent, msg);
    this.deps.editorWindows.broadcastSession(msg);
    this.emitWeb({ channel: "session", payload: msg });
  }

  /** 旁路观察会话消息（桌宠联动），返回取消函数。 */
  observeSession(listener: (msg: HostToWebview) => void): () => void {
    this.sessionObservers.add(listener);
    return () => {
      this.sessionObservers.delete(listener);
    };
  }

  pushDesktop(ev: DesktopEvent): void {
    this.deps.window()?.webContents.send(IPC_CHANNELS.desktopEvent, ev);
    this.emitWeb({ channel: "desktop", payload: ev });
  }

  /** Browser tabs on the Vite origin share this hub. Localhost dev only. */
  subscribeWeb(listener: (frame: WebBridgeFrame) => void): () => void {
    this.webListeners.add(listener);
    return () => {
      this.webListeners.delete(listener);
    };
  }

  dispatchInvoke(raw: unknown): Promise<InvokeResponse<unknown>> {
    return this.onInvoke(raw);
  }

  dispatchSession(raw: unknown, reader: ReaderId = PRIMARY_READER): void {
    const msg = decodeWebviewMessage(raw);
    if (!msg) {
      this.deps.log.warn(`dropping malformed session message: ${safeJson(raw)}`);
      return;
    }
    // 桌宠联动在真正投递之前读一眼文字：命中「打开 X」她立刻起步，不等模型。
    // 这里只是通知，不改变消息本身——会话照常发。
    if (msg.type === "send" || msg.type === "beginTask") {
      try {
        this.deps.onUserPrompt?.(msg.text);
      } catch (err) {
        this.deps.log.warn(`user prompt observer failed: ${describeError(err)}`);
      }
    }
    void this.deps.controller.handle(msg, reader).catch((e: unknown) => {
      this.deps.log.error(`handling ${msg.type} failed: ${describeError(e)}`);
    });
  }

  /**
   * 定向投递一条会话消息：`undefined` = Agent 主窗口，否则是该 editor 的 webContents id。
   *
   * 读者私有的消息（延迟清单 `historyDeferred` 每窗口一份）不能广播 —— 广播出去所有窗口拿到的是
   * 同一份 runIds，后到的会覆盖先到的，两个窗口互相蚀掉对方未读的轮次。
   */
  postSessionTo(editorId: number | undefined, msg: HostToWebview): void {
    if (editorId === undefined) {
      this.deps.window()?.webContents.send(IPC_CHANNELS.sessionEvent, msg);
      return;
    }
    this.deps.editorWindows.sendToWebContents(editorId, msg);
  }

  private emitWeb(frame: WebBridgeFrame): void {
    for (const listener of this.webListeners) {
      try {
        listener(frame);
      } catch (e) {
        this.deps.log.warn(`web bridge listener failed: ${describeError(e)}`);
      }
    }
  }

  /** Merge embedded Editor windows with external workbench launches for sidebar pill state. */
  listOpenEditorWorkspaces(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of [...this.deps.editorWindows.listOpenWorkspaces(), ...this.externalEditorWorkspaces.values()]) {
      const key = workspacePathKey(p);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  }

  broadcastEditorWindows(): void {
    const ev: DesktopEvent = { type: "editor:windows", workspaces: this.listOpenEditorWorkspaces() };
    this.pushDesktop(ev);
    this.deps.editorWindows.broadcast(ev);
  }

  private markExternalEditorOpen(workspace: string): void {
    this.externalEditorWorkspaces.set(workspacePathKey(workspace), workspace);
    this.broadcastEditorWindows();
  }

  private focusAgentWindow(): void {
    const w = this.deps.window();
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }

  applySuggestedTitle(workspace: string, id: string, title: string): void {
    const { store } = this.deps;
    const root = resolveWorkspaceSessionPath(store.recentWorkspaces, workspace);
    // 模型返回前用户可能已改名、删除会话或移除工作区。检查和写入之间不让出主线程。
    const current = store.session(root);
    if (!current || current.taskTitles?.[id] || !title.trim()) return;
    if (store.dismissedTaskKeys.includes(sessionTaskKey({ workspaceRoot: root, runId: id }))) return;
    this.saveTaskTitle(root, id, title);
  }

  private saveTaskTitle(root: string, id: string, title: string): WorkspaceState {
    const { store } = this.deps;
    const current = store.session(root) ?? {
      mode: null,
      toolSurface: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    };
    const next = setTaskTitle(current, id, title);
    store.setSession(root, { taskTitles: next.taskTitles });
    writeDesktopTaskTitle(root, id, title);
    const state = this.workspaceState();
    this.pushDesktop({ type: "workspace", state });
    this.deps.editorWindows.broadcastWorkspace();
    return state;
  }

  workspaceState(): WorkspaceState {
    let current = this.deps.store.currentWorkspace;
    if (!current) {
      const workbench = this.deps.store.recentWorkspaces.find((r) => r.kind === "workbench");
      if (workbench) {
        this.openWorkspace(workbench.path);
        current = this.deps.store.currentWorkspace;
      }
    }
    // 桌宠的 `Pet` 空间不进 Agent 视图：见 `isAgentVisibleSpacePath`。当前正停在那里面时
    // 留一格（宠物带会话跳进来），切走后自动消失。
    const recent = agentVisibleWorkspaces(
      this.deps.store.recentWorkspaces,
      path.join(this.deps.appInfo().userDataDir, PET_SPACE_DIR_NAME),
      current?.path ?? null,
    );
    const toolDefaultsByPath: Record<string, { skills: string[]; connectors: string[]; experts: string[] }> = {};
    const taskTitlesByPath: Record<string, Record<string, string>> = {};
    const pinnedTaskIdsByPath: Record<string, string[]> = {};
    const archivedTaskIdsByPath: Record<string, string[]> = {};
    const collectTaskMeta = (wsPath: string, sess: ReturnType<typeof this.deps.store.session>) => {
      if (sess?.taskTitles && Object.keys(sess.taskTitles).length > 0 && !(wsPath in taskTitlesByPath)) {
        taskTitlesByPath[wsPath] = { ...sess.taskTitles };
      }
      if (sess?.pinnedTaskIds && sess.pinnedTaskIds.length > 0 && !(wsPath in pinnedTaskIdsByPath)) {
        pinnedTaskIdsByPath[wsPath] = [...sess.pinnedTaskIds];
      }
      if (sess?.archivedTaskIds && sess.archivedTaskIds.length > 0 && !(wsPath in archivedTaskIdsByPath)) {
        archivedTaskIdsByPath[wsPath] = [...sess.archivedTaskIds];
      }
    };
    for (const w of recent) {
      const sess = this.deps.store.session(w.path);
      toolDefaultsByPath[w.path] = workspaceToolDefaults(sess);
      collectTaskMeta(w.path, sess);
    }
    // 侧栏也会渲染不在 recentWorkspaces 里的历史/孤儿工作区（如 daemon 返回的会话）；
    // 这些工作区的置顶/归档/重命名、技能绑定同样落盘在 store.sessions 里，必须一并下发，
    // 否则点了没反应（技能页的筛选条也按这棵树列空间）。
    for (const [wsPath, sess] of Object.entries(this.deps.store.snapshot.sessions)) {
      if (recent.some((w) => sameWorkspace(w.path, wsPath))) continue;
      if (!(wsPath in toolDefaultsByPath)) toolDefaultsByPath[wsPath] = workspaceToolDefaults(sess);
      collectTaskMeta(wsPath, sess);
    }
    return {
      current,
      recent,
      session: current ? this.deps.store.session(current.path) : null,
      toolDefaultsByPath,
      taskTitlesByPath,
      pinnedTaskIdsByPath,
      archivedTaskIdsByPath,
    };
  }

  /** 新装技能装进侧栏工作区的 defaultSkills（手动取消勾选是唯一的关闭方式）。
   *  mode=migrate 是改名场景：只把旧名的勾选迁到新名，不扩散到没勾过的工作区。
   *  only 是安装弹窗显式勾选的工作区路径列表：给了就只绑这些，不给则按 mode 处理全部。 */
  /** 「装到全部工作区」的实际清单：侧栏可见空间 + 有历史会话的孤儿空间
   *  （appdata / mens0 这类不在 recentWorkspaces 里的）。安装弹窗和技能页筛选条都按
   *  侧栏树列空间，绑定清单必须同源，否则选中了也落不上 defaultSkills。 */
  private skillBindableSpaces(): Array<{ path: string }> {
    const petRoot = path.join(this.deps.appInfo().userDataDir, PET_SPACE_DIR_NAME);
    const recent = agentVisibleWorkspaces(this.deps.store.recentWorkspaces, petRoot, null);
    const out: Array<{ path: string }> = recent.map((w) => ({ path: w.path }));
    for (const wsPath of Object.keys(this.deps.store.snapshot.sessions)) {
      if (recent.some((w) => sameWorkspace(w.path, wsPath))) continue;
      if (!isAgentVisibleSpacePath(wsPath, petRoot, null)) continue;
      out.push({ path: wsPath });
    }
    return out;
  }

  private bindSkillToWorkspaces(name: string, mode: "add" | "migrate", replace?: string, only?: readonly string[]): void {
    const petRoot = path.join(this.deps.appInfo().userDataDir, PET_SPACE_DIR_NAME);
    const targets: Array<{ path: string }> = only
      ? [...new Set(only.map((p) => p.trim()).filter((p) => p !== ""))]
          .filter((p) => isAgentVisibleSpacePath(p, petRoot, null))
          .map((p) => ({ path: p }))
      : this.skillBindableSpaces();
    let changed = false;
    for (const w of targets) {
      const prev = workspaceToolDefaults(this.deps.store.session(w.path)).skills;
      const hasOld = replace !== undefined && prev.includes(replace);
      const hasNew = prev.includes(name);
      if (hasOld) {
        this.deps.store.setSession(w.path, {
          defaultSkills: [...prev.filter((n) => n !== replace), ...(hasNew ? [] : [name])],
        });
        changed = true;
      } else if (mode === "add" && !hasNew) {
        this.deps.store.setSession(w.path, { defaultSkills: [...prev, name] });
        changed = true;
      }
    }
    if (changed) this.pushDesktop({ type: "workspace", state: this.workspaceState() });
  }

  /**
   * Switch the visible workspace to `p`. Background runs in other workspaces keep
   * streaming; re-opening the current workspace only bumps `lastOpenedMs`.
   */
  openWorkspace(p: string, name?: string): boolean {
    const before = this.deps.store.currentWorkspace?.path ?? null;
    if (before !== p) {
      if (!this.deps.controller.setWorkspace(p, name ?? workspaceName(p))) return false;
    }
    this.deps.store.openWorkspace(p);
    const kept = this.deps.store.recentWorkspaces.some((r) => r.path === p);
    this.deps.log.info(
      `workspace:open: applied ${p} (prev=${before === null ? "none" : before}, inRecents=${kept})`,
    );
    this.pushDesktop({ type: "workspace", state: this.workspaceState() });
    return true;
  }

  /** Sidebar / session file open — laji-vscode (Code OSS) only; embedded editor is deprecated. */
  async openEditorWorkspace(
    workspace: string,
    file?: { relPath: string; line?: number },
    opts?: { newWindow?: boolean; sessionRootRunId?: string | null },
  ): Promise<void> {
    if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
      throw new Error(`not a directory: ${workspace}`);
    }

    const inflightKey = workspacePathKey(workspace);
    const pending = this.editorOpenInflight.get(inflightKey);
    if (pending) return pending;

    const work = this.openEditorWorkspaceOnce(workspace, file, opts);
    this.editorOpenInflight.set(inflightKey, work);
    return work.finally(() => {
      this.editorOpenInflight.delete(inflightKey);
    });
  }

  private async openEditorWorkspaceOnce(
    workspace: string,
    file?: { relPath: string; line?: number },
    opts?: { newWindow?: boolean; sessionRootRunId?: string | null },
  ): Promise<void> {
    const mode = resolveEditorWorkbenchMode(this.deps.store.settings.editorWorkbench);
    const vscodeAvailable = isVscodeWorkbenchAvailable(this.deps.appRoot, app.isPackaged);
    if (mode === "vscode" && vscodeAvailable) {
      try {
        this.deps.store.openWorkspace(workspace);
        this.pushDesktop({ type: "workspace", state: this.workspaceState() });
        const themeSync = publishDesktopThemeSync(this.deps.store.settings.theme);
        const resourcesBinDir = isPackagedInstall(this.deps.appRoot)
          ? path.join(process.resourcesPath, "bin")
          : devResourcesBinDir(this.deps.appRoot);
        const daemonEnv = buildVscodeDaemonLaunchEnv({
          daemon: this.deps.daemon,
          appRoot: this.deps.appRoot,
          configuredDaemonPath: this.deps.store.settings.daemonPath,
          resourcesBinDir,
          preferDaemonBinary: true,
        });
        const explicitSession = opts?.sessionRootRunId?.trim() ?? "";
        const sessionRoot =
          explicitSession !== ""
            ? explicitSession
            : this.deps.controller.focusedSessionRootRunId() ??
              this.deps.store.session(workspace)?.selectedSessionRootRunId?.trim() ??
              null;
        const sess = this.deps.store.session(workspace);
        if (sess?.taskTitles) {
          replaceWorkspaceTaskTitlesInFile(workspace, sess.taskTitles);
        }
        const sessionEnv =
          sessionRoot !== null && sessionRoot !== ""
            ? desktopSessionSyncEnvVars(publishDesktopSessionSync(workspace, sessionRoot))
            : {};
        await launchAgentVscodeWorkbench(
          this.deps.appRoot,
          app.isPackaged,
          workspace,
          file,
          this.deps.log,
          { ...desktopThemeSyncEnvVars(themeSync), ...daemonEnv, ...sessionEnv },
          opts,
        );
        this.markExternalEditorOpen(workspace);
        return;
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        this.deps.log.error(`vscode workbench launch failed: ${detail}`);
        throw e instanceof Error ? e : new Error(detail);
      }
    }

    if (mode === "vscode" && app.isPackaged) {
      const detail = describeMissingCodeInstall(this.deps.appRoot);
      this.deps.log.warn(`Laji Code not available: ${detail}`);
      throw new Error(detail);
    }
    this.deps.store.openWorkspace(workspace);
    this.pushDesktop({ type: "workspace", state: this.workspaceState() });
    if (file) {
      await this.deps.editorWindows.openFile(workspace, file.relPath, file.line);
    } else {
      await this.deps.editorWindows.open(workspace);
    }
  }

  /** Sidebar / Editor session strip — same handler table as `runs:list`. */
  listRuns(): Promise<RunListEntry[]> {
    return (this.handlers["runs:list"] as () => Promise<RunListEntry[]>)();
  }

  openRunFromSidebar(runId: string, workspaceRoot: string): Promise<null> {
    return (this.handlers["runs:open"] as (p: { runId: string; workspaceRoot: string }) => Promise<null>)({
      runId,
      workspaceRoot,
    });
  }

  dismissSidebarRun(
    workspaceRoot: string,
    sessionRootRunId: string,
  ): Promise<InvokeResult<"runs:dismiss">> {
    return (this.handlers["runs:dismiss"] as (p: {
      workspaceRoot: string;
      sessionRootRunId: string;
    }) => Promise<InvokeResult<"runs:dismiss">>) ({ workspaceRoot, sessionRootRunId });
  }

  /** Current session frame for Editor windows (no `ready` handshake). */
  sessionInit(): HostToWebview {
    return this.deps.controller.initMessage();
  }

  completeRequest(params: InvokeParams<"complete:request">): Promise<InvokeResult<"complete:request">> {
    return (this.handlers["complete:request"] as (p: InvokeParams<"complete:request">) => Promise<InvokeResult<"complete:request">>)(
      params,
    );
  }

  skillsList(): InvokeResult<"skills:list"> {
    this.syncSkillBindings();
    const ws = this.deps.store.currentWorkspace?.path ?? null;
    return this.deps.skills.list(ws);
  }

  /** 存量 / 聊天里命令行装的技能（不走 IPC）没进过任何空间的清单时，补齐到所有 Agent
   *  空间的 defaultSkills。名字见过一次就不再自动补：用户把某技能从所有空间取消后，
   *  不能被自动勾回去（取消是唯一关闭方式）。 */
  private syncSkillBindings(): void {
    try {
      const installed = this.deps.skills
        .list(null)
        .skills.filter((s) => s.scope === "global")
        .map((s) => s.name);
      if (installed.length === 0) return;
      const spaces = this.skillBindableSpaces();
      const bound = new Set<string>();
      for (const w of spaces) {
        for (const n of workspaceToolDefaults(this.deps.store.session(w.path)).skills) bound.add(n);
      }
      const seen = new Set(this.deps.store.skillBindingsSeen);
      const fresh = installed.filter((n) => !bound.has(n) && !seen.has(n));
      if (fresh.length === 0) return;
      for (const w of spaces) {
        const prev = workspaceToolDefaults(this.deps.store.session(w.path)).skills;
        this.deps.store.setSession(w.path, {
          defaultSkills: [...prev, ...fresh.filter((n) => !prev.includes(n))],
        });
      }
      for (const n of fresh) seen.add(n);
      this.deps.store.setSkillBindingsSeen([...seen]);
      this.deps.log.info(`skills: backfilled ${fresh.length} unbound skill(s) into all agent spaces`);
      this.pushDesktop({ type: "workspace", state: this.workspaceState() });
    } catch (e) {
      this.deps.log.warn(`skills: binding backfill failed: ${describeError(e)}`);
    }
  }

  mcpList(): Promise<McpListView> {
    return this.mcpListInternal();
  }

  /**
   * Apply settings another host wrote (`<config_dir>/laji-settings.json`), through the exact
   * `settings:set` path so daemon reload, restarts and the settings broadcast stay in one place.
   */
  applySettingsFromPeer(settings: DesktopSettings): Promise<DesktopSettings> {
    return (this.handlers["settings:set"] as (p: { settings: DesktopSettings }) => Promise<DesktopSettings>)({
      settings,
    });
  }

  private isSessionSenderTrusted(sender: WebContents): boolean {
    return this.trusted(sender) || (this.editorTrusted?.(sender) ?? false);
  }

  private trusted(sender: WebContents): boolean {
    const win = this.deps.window();
    if (win !== null && !win.isDestroyed() && sender.id === win.webContents.id) return true;
    return this.deps.isZaomengTrusted?.(sender) ?? false;
  }

  private async onInvoke(raw: unknown): Promise<InvokeResponse<unknown>> {
    const req = decodeInvokeRequest(raw);
    if (!req) {
      this.deps.log.warn(`malformed ipc request rejected: ${safeJson(raw)}`);
      return { ok: false, error: "malformed request" };
    }
    try {
      const handler = this.handlers[req.method] as (p: unknown) => Promise<unknown> | unknown;
      const result = await this.runCached(req.method, req.params, () => handler(req.params));
      return { ok: true, result: result ?? null };
    } catch (e) {
      const text = describeError(e);
      const transportDown = isDaemonTransportFailure(e);
      const missingFile = isEnoent(e) && (req.method === "files:read" || req.method === "files:readBlob");
      if (transportDown) {
        this.deps.log.warn(`${req.method}: ${text}`);
        void this.deps.daemon.recoverConnection();
      } else if (missingFile) {
        this.deps.log.warn(`${req.method}: ${text}`);
      } else {
        this.deps.log.error(`${req.method}: ${text}`);
      }
      return { ok: false, error: text };
    }
  }

  private onSessionPost(event: IpcMainEvent, raw: unknown): void {
    if (!this.isSessionSenderTrusted(event.sender)) return;
    // 带上发送窗口的身份：编辑器窗口的补历史请求必须落到它自己那份延迟队列上。
    this.dispatchSession(raw, this.readerOf(event.sender));
  }

  /**
   * 把 webContents 映射成读者身份。主窗口走 `primary`，其它已登记的编辑器窗口走 `editor:<wcId>`。
   *
   * 不能只看 `deps.window()` 是不是同一个：编辑器窗口的 webContents 也是受信发送者，用
   * 「不是主窗口」判成编辑器即可，未登记的一律按主窗口算（浏览器标签页共享同一个会话视图）。
   */
  private readerOf(sender: WebContents): ReaderId {
    const main = this.deps.window();
    if (main && main.webContents.id === sender.id) return PRIMARY_READER;
    return this.deps.editorWindows.isTrusted(sender) ? (`editor:${sender.id}` as ReaderId) : PRIMARY_READER;
  }

  private requireWorkspace(): string {
    const root = this.deps.store.currentWorkspace?.path;
    if (!root) throw new Error("no workspace selected");
    return root;
  }

  /** 渲染层的图片字节读不到时，直接问系统粘贴板要位图（企业微信截图的临时文件常常已经没了）。 */
  private async saveClipboardImage(): Promise<InvokeResult<"files:saveClipboardImage">> {
    const image = await readClipboardImage();
    if (image === null) throw new Error("clipboard has no readable image data");
    const saved = await this.deps.files.saveClipboardImage(this.requireWorkspace(), image.bytes, {
      name: image.fileName,
      mimeType: image.mimeType,
    });
    if (saved === null) throw new Error("clipboard image is empty or bigger than the attachment limit");
    return saved;
  }

  /**
   * 当前工作区的生成队列。
   *
   * 本地引擎只有一块显存，两个 job 一起跑就是一起 OOM，所以出片排队走这里：
   * 队列跟工作区绑定、落盘保存，切项目不会串任务，重开窗口能接着看。
   */
  private studioQueueFor(workspace: string): Promise<StudioQueue> {
    if (this.studioQueueCache?.ws !== workspace) {
      this.studioQueueCache = { ws: workspace, queue: StudioQueue.open(workspace) };
    }
    return this.studioQueueCache.queue;
  }

  /**
   * Single funnel for every invoke: the read-only git channels are served from the
   * snapshot cache, and any channel that can have moved the index/refs/work tree
   * drops that cache before the renderer's follow-up reload can read it back.
   * Everything else passes straight through.
   *
   * The cache exists because one `git` spawn costs ~0.7-1.4 s of Windows process
   * creation (see git-cache.ts), while the panels ask for the same status / log /
   * conflict answers dozens of times per session.
   */
  private async runCached<T>(method: string, params: unknown, run: () => Promise<T> | T): Promise<T> {
    const key = this.cacheKeyFor(method, params);
    const drops = GIT_WRITE_METHODS.has(method) || FILE_WRITE_METHODS.has(method);
    const started = Date.now();
    let value: T;
    if (key === null) {
      value = await Promise.resolve(run()).finally(() => {
        if (drops) invalidateGitCache();
      });
    } else {
      value = await cachedGitRead(key, GIT_READ_TTL[method] ?? 0, async () => run()).finally(() => {
        if (drops) invalidateGitCache();
      });
    }
    // A hit is ~0 ms; anything above this crossed the "user can see a spinner"
    // line, so leave a breadcrumb that makes a slow panel diagnosable from the log
    // instead of by feel (process-creation cost varies wildly per machine).
    if (key !== null) {
      const ms = Date.now() - started;
      if (ms >= 250) this.deps.log.info(`[git] ${method} ${ms}ms (spawned)`);
    }
    // Switching workspaces changes what every git channel answers; warm the two
    // snapshots the opened workspace's panels read first.
    if (method === "workspace:open") this.prewarmGit();
    return value;
  }

  /** Cache key for one request, or null when the channel is not cacheable (no
   *  workspace selected yet, or a channel outside {@link GIT_READ_TTL}). */
  private cacheKeyFor(method: string, params: unknown): string | null {
    if (!(method in GIT_READ_TTL)) return null;
    let root: string;
    try {
      root = this.requireWorkspace();
    } catch {
      return null;
    }
    return gitReadKey(method, root, params);
  }

  /** IDEA's background refresh: after the frame regains focus (an external editor or
   *  a fetch may have moved the tree) the snapshots are dropped, so re-compute the
   *  two every git surface asks for first. Fire-and-forget — the answers land in the
   *  cache, nobody waits, and "not a repo" is a no-op. */
  private prewarmGit(): void {
    try {
      this.requireWorkspace();
    } catch {
      return;
    }
    void this.dispatchInvoke({ method: "git:status", params: {} }).catch(() => {});
    void this.dispatchInvoke({ method: "git:log", params: { limit: 200 } }).catch(() => {});
  }

  private buildHandlers(): Handlers {
    const d = this.deps;
    /**
     * 装完 / 启用后立刻把插件声明的 MCP server 连上。
     *
     * 引擎是「按需连接」——`config.toml` 里写了 `[[mcp.servers]]` 只是登记，握手要
     * 等用户到 MCP 页点「重连」。桥接插件靠这条 MCP 提供工具，不主动连一次的话，
     * 用户看到的就是"装好了但工具箱里什么都没有"，也就是前几轮那个投诉。
     */
    const connectPluginMcp = async (id: string): Promise<void> => {
      const card = d.plugins.list().plugins.find((p) => p.id === id);
      const names = (card?.items ?? []).filter((item) => item.kind === "mcp").map((item) => item.name);
      if (names.length === 0) return;
      let client: Awaited<ReturnType<typeof d.daemon.ensureClient>>;
      try {
        client = await d.daemon.ensureClient();
      } catch (e) {
        d.log.warn(`plugin ${id}: cannot reach daemon to connect MCP (${e instanceof Error ? e.message : String(e)})`);
        return;
      }
      for (const name of names) {
        try {
          const res = await client.reloadMcpServer(name, { authorize: false });
          d.log.info(
            `plugin ${id}: mcp ${name} connected, +${res.tools_added?.length ?? 0} tool(s)`,
          );
        } catch (e) {
          d.log.warn(`plugin ${id}: mcp ${name} connect failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    return {
      "app:info": () => d.appInfo(),
      "zaomeng:open": () => {
        d.openZaomeng();
        return null;
      },
      "workspace:state": () => this.workspaceState(),
      "workspace:pick": async () => {
        if (workspacePickInFlight) {
          d.log.warn("workspace:pick: a directory dialog is already open; dropping the repeat click");
          return null;
        }
        workspacePickInFlight = true;
        const startedAt = Date.now();
        const win = d.window();
        d.log.info(
          `workspace:pick: opening (owner=${
            win === null ? "none" : `${win.isVisible() ? "visible" : "hidden"}/${win.isFocused() ? "focused" : "unfocused"}`
          })`,
        );
        try {
          // A modal dialog owned by an unfocused window can be created behind the
          // foreground window on Windows; bring the owner forward first.
          if (win) {
            if (!win.isVisible()) win.show();
            if (!win.isFocused()) win.focus();
          }
          const options = { properties: ["openDirectory" as const, "createDirectory" as const], title: "Select workspace" };
          const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
          const picked = res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
          d.log.info(
            `workspace:pick: ${picked === null ? "canceled" : `picked ${picked}`} after ${Date.now() - startedAt}ms`,
          );
          return picked;
        } catch (e) {
          d.log.error(`workspace:pick: failed after ${Date.now() - startedAt}ms: ${e instanceof Error ? e.message : String(e)}`);
          throw e;
        } finally {
          workspacePickInFlight = false;
        }
      },
      "studio:space": ({ specId }) => {
        // 创造模式不挂在工作区的最近列表上：这里给它一个固定的自建目录，
        // 每个工作室一个子目录，会话不会和默认皮肤混在一起。
        const safe = specId.replace(/[^A-Za-z0-9_-]/g, "") || "space";
        const root = path.join(d.appInfo().userDataDir, STUDIO_SPACE_DIR_NAME, safe);
        fs.mkdirSync(root, { recursive: true });
        return root;
      },
      "studio:models": ({ specId }) => readStudioModels(d.appInfo().userDataDir, specId),
      "studio:models:save": async ({ specId, config }) => {
        const userDataDir = d.appInfo().userDataDir;
        const before = readStudioModels(userDataDir, specId);
        const saved = writeStudioModels(userDataDir, specId, config);
        // 删掉的条目要把 secret 槽一起清掉，否则下次同名 id 会拿到旧 key。
        for (const gone of before.models) {
          if (!saved.models.some((m) => m.id === gone.id)) d.secrets.setModelApiKey(gone.id, "");
        }
        d.syncModelProfiles();
        await applyDaemonConfigReload(d.daemon, d.log, `studio models (${specId})`);
        // reload 可能重启了 daemon，内存表是空的 → 逐个补推。
        for (const m of saved.models) await pushDaemonModelKey(d.daemon, d.secrets, d.log, m.id);
        return saved;
      },
      /** 工作台自己的模型池：生图 / 视频 / 文本三类共用一份，全局一份不按工作室分。 */
      "studio:wbModels": () => readWorkbenchModels(d.appInfo().userDataDir),
      "studio:wbModels:save": ({ config }) => {
        const userDataDir = d.appInfo().userDataDir;
        const before = readWorkbenchModels(userDataDir);
        const saved = writeWorkbenchModels(userDataDir, config);
        // 删掉的条目要把 secret 槽一起清掉，否则下次同名 id 会拿到旧 key。
        for (const gone of before.models) {
          if (!saved.models.some((m) => m.id === gone.id)) d.secrets.setModelApiKey(gone.id, "");
        }
        d.log.info(`studio wbModels saved: ${saved.models.length} model(s)`);
        return saved;
      },
      "workspace:open": ({ path: p }) => {
        this.deps.log.info(`workspace:open: requested ${p}`);
        if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
          this.deps.log.warn(`workspace:open: not a directory: ${p}`);
          throw new Error(`not a directory: ${p}`);
        }
        if (!this.openWorkspace(p)) throw new Error("cancel the current run before switching workspaces");
        return this.workspaceState();
      },
      "workspace:remove": ({ path: p }) => {
        if (d.store.recentWorkspaces.find((r) => r.path === p)?.kind === "workbench") {
          throw new Error("the default workspace cannot be removed");
        }
        if (d.store.currentWorkspace?.path === p) {
          if (!d.controller.setWorkspace(null, "")) throw new Error("cancel the current run before removing this workspace");
        }
        d.store.removeWorkspace(p);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "workspace:reorder": ({ paths }) => {
        if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string")) throw new Error("paths must be string[]");
        d.store.reorderWorkspaces(paths);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "workspace:revealInFolder": ({ path: p }) => {
        // Sidebar spaces are absolute roots that may lie outside the current workspace (another
        // space, a run's worktree), so this does not go through `insideOrThrow`.
        if (!path.isAbsolute(p)) throw new Error(`absolute path required: ${p}`);
        shell.showItemInFolder(p);
        return true;
      },
      "workspace:setToolDefaults": ({ path: p, defaultSkills, defaultConnectors, defaultExperts }) => {
        if (typeof p !== "string" || p.trim() === "") throw new Error("path required");
        const patch: Partial<import("../shared/state").WorkspaceSession> = {};
        if (defaultSkills !== undefined) {
          patch.defaultSkills = defaultSkills.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        if (defaultConnectors !== undefined) {
          patch.defaultConnectors = defaultConnectors.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        if (defaultExperts !== undefined) {
          patch.defaultExperts = defaultExperts.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        d.store.setSession(p, patch);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:setToolSelection": ({ path: p, sessionRootRunId, skills, connectors, experts }) => {
        if (typeof p !== "string" || p.trim() === "") throw new Error("path required");
        if (typeof sessionRootRunId !== "string" || sessionRootRunId.trim() === "") {
          throw new Error("sessionRootRunId required");
        }
        const current = d.store.session(p) ?? {
          mode: null,
          toolSurface: null,
          modelId: null,
          parentRunId: null,
          selectedSessionRootRunId: null,
        };
        const wsDefaults = workspaceToolDefaults(current);
        const patch: Partial<import("../shared/state").TaskToolSelection> = {};
        if (skills !== undefined) {
          patch.skills = skills.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        if (connectors !== undefined) {
          patch.connectors = connectors.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        if (experts !== undefined) {
          patch.experts = experts.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        const next = patchTaskToolSelection(current, sessionRootRunId, patch, wsDefaults);
        d.store.setSession(p, { taskToolDefaults: next.taskToolDefaults });
        // 同一份选择也进活跃 Run：否则运行中改技能 / MCP / 专家要等下一次会话才有效。
        const picked = next.taskToolDefaults?.[sessionRootRunId];
        if (picked && d.controller.focusedSessionRootRunId() === sessionRootRunId) {
          d.controller.setComposerPicks(sessionRootRunId, {
            skills: picked.skills,
            connectors: picked.connectors,
            experts: picked.experts,
          });
        }
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:migrateToolSelection": ({ path: p, fromSessionRootRunId, toSessionRootRunId }) => {
        if (typeof p !== "string" || p.trim() === "") throw new Error("path required");
        if (typeof fromSessionRootRunId !== "string" || fromSessionRootRunId.trim() === "") {
          throw new Error("fromSessionRootRunId required");
        }
        if (typeof toSessionRootRunId !== "string" || toSessionRootRunId.trim() === "") {
          throw new Error("toSessionRootRunId required");
        }
        const current = d.store.session(p);
        if (!current) return this.workspaceState();
        const next = migrateTaskToolSelection(current, fromSessionRootRunId, toSessionRootRunId);
        if (next === current) return this.workspaceState();
        d.store.setSession(p, { taskToolDefaults: next.taskToolDefaults });
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:setTaskTitle": ({ path: rawPath, sessionRootRunId, title }) => {
        if (typeof rawPath !== "string" || rawPath.trim() === "") throw new Error("path required");
        const p = resolveWorkspaceSessionPath(d.store.recentWorkspaces, rawPath);
        if (typeof sessionRootRunId !== "string" || sessionRootRunId.trim() === "") {
          throw new Error("sessionRootRunId required");
        }
        if (typeof title !== "string") throw new Error("title required");
        const trimmed = title.trim();
        if (trimmed === "") throw new Error("title required");
        return this.saveTaskTitle(p, sessionRootRunId, trimmed);
      },
      "session:setTaskPinned": ({ path: rawPath, sessionRootRunId, pinned }) => {
        if (typeof rawPath !== "string" || rawPath.trim() === "") throw new Error("path required");
        const p = resolveWorkspaceSessionPath(d.store.recentWorkspaces, rawPath);
        if (typeof sessionRootRunId !== "string" || sessionRootRunId.trim() === "") {
          throw new Error("sessionRootRunId required");
        }
        if (typeof pinned !== "boolean") throw new Error("pinned required");
        const current = d.store.session(p) ?? {
          mode: null,
          toolSurface: null,
          modelId: null,
          parentRunId: null,
          selectedSessionRootRunId: null,
        };
        const next = setTaskPinned(current, sessionRootRunId, pinned);
        d.store.setSession(p, { pinnedTaskIds: next.pinnedTaskIds });
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:setTaskArchived": ({ path: rawPath, sessionRootRunId, archived }) => {
        if (typeof rawPath !== "string" || rawPath.trim() === "") throw new Error("path required");
        const p = resolveWorkspaceSessionPath(d.store.recentWorkspaces, rawPath);
        if (typeof sessionRootRunId !== "string" || sessionRootRunId.trim() === "") {
          throw new Error("sessionRootRunId required");
        }
        if (typeof archived !== "boolean") throw new Error("archived required");
        const current = d.store.session(p) ?? {
          mode: null,
          toolSurface: null,
          modelId: null,
          parentRunId: null,
          selectedSessionRootRunId: null,
        };
        const next = setTaskArchived(current, sessionRootRunId, archived);
        // 归档会顺手取消置顶，两个列表一并写回。
        d.store.setSession(p, {
          archivedTaskIds: next.archivedTaskIds,
          pinnedTaskIds: next.pinnedTaskIds,
        });
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:share": async ({ runId, workspaceRoot }) => {
        if (typeof runId !== "string" || runId === "") throw new Error("runId required");
        if (typeof workspaceRoot !== "string" || workspaceRoot === "") throw new Error("workspaceRoot required");
        if (runId.startsWith("sidebar-draft:")) throw new Error("nothing to share");
        await d.controller.openRunFromSidebar(runId, workspaceRoot, workspaceName(workspaceRoot));
        await d.controller.shareSession();
        return null;
      },
      "runs:list": async () => {
        try {
          const client = await d.daemon.ensureClient();
          const dismissed = new Set(d.store.dismissedTaskKeys);
          const hidden = d.scheduledJobs.hiddenRunIds();
          // 桌宠 `Pet` 空间的会话归桌宠窗口，不进 Agent 侧栏 / 「更多会话」；
          // 当前工作区例外（宠物带会话跳进来时用户要看得见自己在哪）。
          const petRoot = path.join(d.appInfo().userDataDir, PET_SPACE_DIR_NAME);
          const currentRoot = d.store.currentWorkspace?.path ?? null;
          const merged = (await listRunsForSidebar(client, dismissed))
            .filter(
              (run) =>
                !hidden.has(run.runId) &&
                isAgentVisibleSpacePath(run.workspaceRoot, petRoot, currentRoot),
            );
          const workbench = d.store.recentWorkspaces.find((w) => w.kind === "workbench");
          const workbenchPath = workbench?.path ?? path.join(d.appInfo().userDataDir, WORKBENCH_DIR_NAME);
          if (isWorkbenchDemoEnabled(workbenchPath)) {
            const demoIds = new Set(merged.filter((r) => r.workspaceRoot === workbenchPath).map((r) => r.runId));
            const demoRuns = buildWorkbenchDemoRunList(workbenchPath).filter((r) => !demoIds.has(r.runId));
            return [...demoRuns, ...merged].sort((a, b) => b.createdAtMs - a.createdAtMs);
          }
          return merged;
        } catch (e) {
          if (isDaemonTransportFailure(e)) {
            void d.daemon.recoverConnection();
            return [];
          }
          throw e;
        }
      },
      "runs:dismiss": async ({ workspaceRoot, sessionRootRunId }) => {
        if (typeof workspaceRoot !== "string" || workspaceRoot === "") throw new Error("workspaceRoot required");
        if (typeof sessionRootRunId !== "string" || sessionRootRunId === "") throw new Error("sessionRootRunId required");
        // 先落本地隐藏，再去 daemon 清理：工作区目录被外部删掉、或 daemon 版本较旧时，
        // purge 会失败；此时若先 purge 就会连带跳过本地隐藏，整个工作区都卡在侧栏删不掉。
        const key = sessionTaskKey({ workspaceRoot, runId: sessionRootRunId });
        d.store.dismissTask(key);
        const wsSession = d.store.session(workspaceRoot);
        if (wsSession) {
          let cleaned = removeTaskToolSelection(wsSession, sessionRootRunId);
          cleaned = removeTaskTitle(cleaned, sessionRootRunId);
          cleaned = removeTaskPinned(cleaned, sessionRootRunId);
          cleaned = removeTaskArchived(cleaned, sessionRootRunId);
          if (cleaned !== wsSession) {
            d.store.setSession(workspaceRoot, {
              taskToolDefaults: cleaned.taskToolDefaults,
              taskTitles: cleaned.taskTitles,
              pinnedTaskIds: cleaned.pinnedTaskIds,
              archivedTaskIds: cleaned.archivedTaskIds,
            });
          }
        }
        let deletedRunIds: string[] = [];
        try {
          deletedRunIds = await d.controller.purgeSidebarSession(workspaceRoot, sessionRootRunId);
        } catch {
          // daemon 记录留待 daemon 恢复后再清；本地已隐藏，侧栏不再显示该会话。
          deletedRunIds = [];
        }
        return { dismissedTaskKeys: d.store.dismissedTaskKeys, deletedRunIds };
      },
      "runs:open": async ({ runId, workspaceRoot }) => {
        if (typeof runId !== "string" || runId === "") throw new Error("runId required");
        if (runId.startsWith("sidebar-draft:")) return null;
        if (typeof workspaceRoot !== "string" || workspaceRoot === "") throw new Error("workspaceRoot required");
        if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
          throw new Error(`not a directory: ${workspaceRoot}`);
        }
        const switching = d.store.currentWorkspace?.path !== workspaceRoot;
        if (switching) {
          d.store.openWorkspace(workspaceRoot);
          this.pushDesktop({ type: "workspace", state: this.workspaceState() });
          d.editorWindows.broadcastWorkspace();
        }
        await d.controller.openRunFromSidebar(runId, workspaceRoot, workspaceName(workspaceRoot));
        return null;
      },
      "files:search": async ({ query, limit }) => {
        const root = this.requireWorkspace();
        return d.files.search(root, query, Math.min(FILE_SEARCH_MAX, Math.max(1, Math.floor(limit))));
      },
      "files:tree": ({ dir }) => d.files.tree(this.requireWorkspace(), dir),
      "files:create": ({ dir, name, kind }) => d.files.create(this.requireWorkspace(), dir, name, kind),
      "files:read": ({ path: p }) => d.files.read(this.requireWorkspace(), p),
      "files:write": ({ path: p, content }) => d.files.write(this.requireWorkspace(), p, content),
      "files:readBlob": ({ path: p }) => d.files.readBlob(this.requireWorkspace(), p),
      "files:savePaste": ({ items }) => d.files.savePaste(this.requireWorkspace(), items),
      "files:saveClipboardImage": () => this.saveClipboardImage(),
      "files:beginPasteUpload": ({ name, mimeType }) => d.files.beginPasteUpload(this.requireWorkspace(), { name, mimeType }),
      "files:appendPasteUpload": ({ uploadId, dataBase64 }) => d.files.appendPasteUpload(uploadId, dataBase64),
      "files:finishPasteUpload": ({ uploadId }) => d.files.finishPasteUpload(this.requireWorkspace(), uploadId),
      "files:abortPasteUpload": ({ uploadId }) => d.files.abortPasteUpload(uploadId),
      "refs:get": () => d.files.referenceDirs(this.requireWorkspace()),
      "refs:set": ({ dirs }) => d.files.setReferenceDirs(this.requireWorkspace(), dirs),
      "refs:scopes": () => d.files.referenceScopes(this.requireWorkspace()),
      "refs:setScopes": ({ entries }) => d.files.setReferenceScopes(this.requireWorkspace(), entries),
      "files:openExternal": async ({ path: p }) => {
        const abs = insideOrThrow(this.requireWorkspace(), p);
        const err = await shell.openPath(abs);
        if (err !== "") throw new Error(err);
        return true;
      },
      "files:openInBrowser": async ({ path: p }) => {
        await openPathInBrowser(requireOnDisk(insideOrThrow(this.requireWorkspace(), p)));
        return true;
      },
      "files:resolvePath": ({ path: p }) => insideOrThrow(this.requireWorkspace(), p),
      "files:checkMarkdownLinks": ({ workspaceRoot, paths, exact }) => d.controller.checkMarkdownLinks(workspaceRoot, paths, exact),
      "files:existingPaths": ({ paths }) => {
        const root = this.requireWorkspace();
        let escaped = 0;
        const existing: string[] = [];
        for (const p of paths) {
          let abs: string;
          try {
            abs = insideOrThrow(root, p);
          } catch {
            escaped += 1;
            continue;
          }
          try {
            if (fs.statSync(abs).isFile()) existing.push(p);
          } catch {
            // Not on disk: a real verdict for this path (created and deleted within the run).
          }
        }
        // Paths outside the current workspace (worktree / another space) say nothing about whether
        // the file is gone. Returning `[]` here would hide every change row at once, so report
        // "cannot tell" instead and let the renderer keep the rows.
        return escaped > 0 ? null : existing;
      },
      "files:revealInFolder": async ({ path: p }) => {
        const root = this.requireWorkspace();
        // Prose chips carry shorthand paths (`renderer/components/ChatView.tsx`); resolve them the
        // same way 「打开文件」 does, so the two menu items can never disagree.
        const target = (await d.controller.resolveLoosePath(p)) ?? p;
        // 引用目录是工作区外的绝对路径：定位文件管理器不暴露内容也不写入，直通。
        shell.showItemInFolder(path.isAbsolute(target) ? target : requireOnDisk(insideOrThrow(root, target)));
        return true;
      },
      "files:saveAs": async ({ path: p }) => {
        const abs = requireOnDisk(insideOrThrow(this.requireWorkspace(), p));
        const ext = path.extname(abs).replace(/^\./, "");
        const win = d.window();
        const options = {
          title: "Save a copy",
          defaultPath: path.join(app.getPath("downloads"), path.basename(abs)),
          filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined,
        };
        const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        if (res.canceled || !res.filePath) return { canceled: true as const, to: "" };
        fs.copyFileSync(abs, res.filePath);
        // The file now lives somewhere the user chose; point at it instead of leaving them hunting.
        shell.showItemInFolder(res.filePath);
        return { canceled: false as const, to: res.filePath };
      },
      "files:openSnippet": ({ text, ext, mode }) => openSnippet(text, ext, mode),
      "git:status": async () => gitStatusSummary(this.requireWorkspace()),
      "git:branch": async () => gitBranchInfo(this.requireWorkspace()),
      "git:log": async ({ limit, skip, ref }) => gitLogSummary(this.requireWorkspace(), limit ?? 200, skip ?? 0, ref),
      "git:commit": async ({ message, paths, amend, taskId }) =>
        withGitTask(taskId, (signal) =>
          gitCommit(this.requireWorkspace(), { message, paths, amend: amend ?? false }, signal),
        ),
      "git:diff": async ({ path, mode, hash }) => {
        const root = this.requireWorkspace();
        // Same ceiling the Files tab uses for a single document.
        const maxBytes = 4 * 1024 * 1024;
        if (mode === "commit") {
          if (!hash) throw new Error("git:diff requires hash when mode=commit");
          return gitCommitFileDiff(root, hash, path, maxBytes);
        }
        return gitWorktreeDiff(root, path, maxBytes);
      },
      "git:push": async ({ taskId }) => withGitTask(taskId, (signal) => gitPush(this.requireWorkspace(), signal)),
      "git:pull": async ({ mode, taskId }) =>
        withGitTask(taskId, (signal) => gitPull(this.requireWorkspace(), mode, signal)),
      "git:pushPreview": async () => gitPushPreview(this.requireWorkspace()),
      "git:pushTo": async ({ remote, refspec, taskId }) =>
        withGitTask(taskId, (signal) => gitPushTo(this.requireWorkspace(), remote, refspec, signal)),
      "git:cancelTask": async ({ taskId }) => {
        gitTaskAborts.get(taskId)?.abort();
        return { ok: true };
      },
      "git:messageHistory": async () => gitMessageHistory(this.requireWorkspace()),
      "git:rollbackFiles": async ({ paths }) => gitRollbackFiles(this.requireWorkspace(), paths),
      "git:deleteFiles": async ({ paths }) => gitDeleteFiles(this.requireWorkspace(), paths),
      "git:addFiles": async ({ paths }) => gitAddFiles(this.requireWorkspace(), paths),
      "git:ignoreAdd": async ({ path }) => gitIgnoreAdd(this.requireWorkspace(), path),
      "git:diffPatch": async ({ paths }) => gitDiffPatch(this.requireWorkspace(), paths),
      "git:checkout": async ({ branch, taskId }) =>
        withGitTask(taskId, (signal) => gitCheckoutBranch(this.requireWorkspace(), branch, signal)),
      "git:checkoutForce": async ({ branch, taskId }) =>
        withGitTask(taskId, (signal) => gitCheckoutForce(this.requireWorkspace(), branch, signal)),
      "git:checkoutSmart": async ({ branch, taskId }) =>
        withGitTask(taskId, (signal) => gitCheckoutSmart(this.requireWorkspace(), branch, signal)),
      "git:checkoutTag": async ({ tag, taskId }) =>
        withGitTask(taskId, (signal) => gitCheckoutTag(this.requireWorkspace(), tag, signal)),
      "git:branchCreate": async ({ name, startPoint }) =>
        gitBranchCreate(this.requireWorkspace(), name, startPoint),
      "git:branchDelete": async ({ name, force }) =>
        gitBranchDelete(this.requireWorkspace(), name, force ?? false),
      "git:tagCreate": async ({ name, startPoint }) => gitTagCreate(this.requireWorkspace(), name, startPoint),
      "git:cherryPick": async ({ hash, taskId }) =>
        withGitTask(taskId, (signal) => gitCherryPick(this.requireWorkspace(), hash, signal)),
      "git:revert": async ({ hash, taskId }) =>
        withGitTask(taskId, (signal) => gitRevert(this.requireWorkspace(), hash, signal)),
      "git:merge": async ({ branch, taskId }) =>
        withGitTask(taskId, (signal) => gitMerge(this.requireWorkspace(), branch, signal)),
      "git:resetMixed": async ({ hash, taskId }) =>
        withGitTask(taskId, (signal) => gitResetMixed(this.requireWorkspace(), hash, signal)),
      "git:createPatch": async ({ hash }) => gitCreatePatch(this.requireWorkspace(), hash),
      "git:dropCommit": async ({ hash, taskId }) =>
        withGitTask(taskId, (signal) => gitDropCommit(this.requireWorkspace(), hash, signal)),
      "git:squashCommit": async ({ hashes, message, taskId }) =>
        withGitTask(taskId, (signal) => gitSquashCommit(this.requireWorkspace(), hashes, message, signal)),
      "git:rewordCommit": async ({ hash, message, taskId }) =>
        withGitTask(taskId, (signal) => gitRewordCommit(this.requireWorkspace(), hash, message, signal)),
      "git:undoSquash": async ({ head, taskId }) =>
        withGitTask(taskId, (signal) => gitUndoSquash(this.requireWorkspace(), head, signal)),
      "git:squashUndoInfo": async () => gitSquashUndoInfo(this.requireWorkspace()),
      "git:commitMessages": async ({ hashes }) => gitCommitMessages(this.requireWorkspace(), hashes),
      "git:rebaseOnto": async ({ ref, taskId }) =>
        withGitTask(taskId, (signal) => gitRebaseOnto(this.requireWorkspace(), ref, signal)),
      "git:pullBranch": async ({ remote, short, mode, taskId }) =>
        withGitTask(taskId, (signal) => gitPullBranch(this.requireWorkspace(), remote, short, mode, signal)),
      "git:compareRefs": async ({ ref }) => gitCompareRefs(this.requireWorkspace(), ref),
      "git:unmergedFiles": async () => ({ files: await gitUnmergedFiles(this.requireWorkspace()) }),
      "git:conflictSource": async () => gitConflictSource(this.requireWorkspace()),
      "git:resolveConflict": async ({ path, side }) => gitResolveConflict(this.requireWorkspace(), path, side),
      "git:markResolved": async ({ path }) => gitMarkResolved(this.requireWorkspace(), path),
      "git:conflictVersions": async ({ path }) => gitConflictFileVersions(this.requireWorkspace(), path),
      "git:writeConflictResolution": async ({ path, content }) =>
        gitWriteConflictResolution(this.requireWorkspace(), path, content),
      "settings:get": () => d.store.settings,
      "settings:set": async ({ settings }) => {
        const prev = d.store.settings;
        // Merge with store first: renderer can send before hydration (e.g. view prefs on boot).
        const normalized = normalizeSettings({ ...d.store.settings, ...settings });
        d.store.setSettings(normalized);
        // Synchronous disk write: dev `build:win` force-stops Electron without `shutdown()`.
        d.store.flush();
        publishDesktopThemeSync(normalized.theme);
        publishDesktopUiPrefs(normalized);
        try {
          publishSharedSettings(normalized);
        } catch (e) {
          d.log.warn(`shared settings publish failed: ${describeError(e)}`);
        }
        d.controller.updateSettings(d.sessionSettings());
        d.onSettingsChanged();
        const runtimeChanged = settingsRequireRuntimeRestart(prev, normalized);
        if (runtimeChanged) {
          try {
            writeRuntimeBudget(subagentRuntimeBudget(normalized));
          } catch (e) {
            d.log.warn(`runtime budget write failed: ${describeError(e)}`);
          }
          try {
            writeContextBudget(normalized);
          } catch (e) {
            d.log.warn(`context budget write failed: ${describeError(e)}`);
          }
          try {
            writeMemoryInduction(normalized);
          } catch (e) {
            d.log.warn(`memory induction write failed: ${describeError(e)}`);
          }
        }
        // `[hints]` 不属于 `settingsRequireRuntimeRestart`（那条路会重启 daemon），
        // 它走 `ReloadLocalConfig` 的 `set_hints` 热替换，所以单独判、单独写。
        if (prev.todosHint !== normalized.todosHint || prev.todosMinSteps !== normalized.todosMinSteps) {
          try {
            writeHintsSection(normalized);
          } catch (e) {
            d.log.warn(`hints section write failed: ${describeError(e)}`);
          }
        }
        if (settingsRequireDaemonPathRestart(prev, normalized)) {
          d.syncSecurityPolicy();
          d.daemon.reconfigure();
          await d.daemon.restart();
        } else if (runtimeChanged) {
          if (settingsRequireDaemonConfigReload(prev, normalized)) d.syncModelProfiles();
          d.syncSecurityPolicy();
          await d.daemon.restart();
        } else if (settingsRequireDaemonConfigReload(prev, normalized)) {
          d.syncModelProfiles();
          d.syncSecurityPolicy();
          await applyDaemonConfigReload(d.daemon, d.log, "settings");
        }
        // 模型账号变更后 daemon 的 profile 目录已换：本进程的 catalog 快照跟着重拉，
        // 否则 Composer 继续列出刚删掉的模型（磁盘已清、UI 还在）。
        if (runtimeChanged || settingsRequireDaemonConfigReload(prev, normalized)) {
          await d.controller.resyncModelCatalog();
        }
        const ev = { type: "settings" as const, settings: normalized };
        this.pushDesktop(ev);
        d.editorWindows.broadcast(ev);
        d.editorWindows.refreshTitleBarTheme();
        return normalized;
      },
      // The renderer reports the theme it painted. Main resolves the theme on a separate path
      // (`index.html` starts dark, a settings round-trip can fail, the OS theme can drift), so the
      // native window chrome would otherwise keep a stale tint.
      "desktop:chromeTheme": ({ theme, dimmed, skin, accent, chromeColor }) => {
        d.applyChromeTheme(theme === "dark" ? "dark" : "light", dimmed === true, skin ?? "", accent, chromeColor);
        return null;
      },
      // 首帧皮肤就绪 —— 主进程据此才显示主窗口，避免先露默认皮肤再切走。
      "ui:ready": () => {
        d.onUiReady?.();
        return null;
      },
      /**
       * 创造模式的「上传」：弹系统文件对话框，把选中的素材复制进工作区 `素材/`。
       *
       * 取消不是失败 —— 回 `canceled: true`，界面据此什么都不做。
       */
      "studio:pickUpload": async ({ accept, dramaDir }) => {
        const workspace = this.requireWorkspace();
        const win = d.window();
        // Windows 上对话框可能开到后台去：先把这个窗口拉到前面。
        if (win) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
        }
        /* 项目包这个入口要能选文件夹（解压好的包直接读），所以放开 openDirectory。 */
        const folderable = accept === undefined || accept === "all" || accept === "pack";
        const options = {
          properties: folderable
            ? ["openFile" as const, "openDirectory" as const, "multiSelections" as const]
            : ["openFile" as const, "multiSelections" as const],
          title:
            accept === "pack"
              ? "选择一个项目包（zip 或文件夹）"
              : folderable
                ? "选择素材，或一份项目包（zip / 文件夹）"
                : "选择参考素材",
          filters: studioUploadFilters(accept),
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        if (res.canceled || res.filePaths.length === 0) return { canceled: true, items: [], failed: [] };
        /* 选的是一份 zip 或一个目录：那是整部剧的项目包，不是一张参考图。
           当素材复制进去只会变成一份没用的附件。 */
        const only = res.filePaths[0];
        if (res.filePaths.length === 1 && only !== undefined && isPackSource(only)) {
          const pack = await runProjectPack(workspace, only, d.log, dramaDir);
          return { canceled: false, items: [], failed: [], pack };
        }
        const { items, failed } = await importStudioMedia(workspace, res.filePaths, accept, dramaDir);
        d.log.info(`studio:pickUpload: ${items.length} imported, ${failed.length} failed`);
        return { canceled: false, items, failed };
      },
      /**
       * 粘贴 / 拖放进来的文件：没有磁盘路径，直接把字节写进 `素材/`。
       * 和 pickUpload 回同一份结果，界面处理不分两套。
       */
      "studio:importFiles": async ({ files, accept, dramaDir }) => {
        const workspace = this.requireWorkspace();
        const { items, failed } = await importStudioBlobs(
          workspace,
          Array.isArray(files) ? files : [],
          accept,
          dramaDir,
        );
        d.log.info(`studio:importFiles: ${items.length} imported, ${failed.length} failed`);
        return { canceled: false, items, failed };
      },
      /**
       * 资产页的数据源：扫工作区的 `素材/` 和 `产物/`。
       *
       * 不读渲染层存的历史 —— 目录才是「我到底有什么」的唯一事实。
       */
      "studio:assets": async ({ dramaDir }) => {
        const workspace = this.requireWorkspace();
        const items = await listStudioAssets(workspace, dramaDir);
        d.log.info(`studio:assets: ${items.length} files`);
        return items;
      },
      /**
       * 智能导入角色包：选一个 zip 或文件夹，里面按人名分目录，一次把角色卡建好。
       * 图片落进 `素材/<名称-id>/角色/<名字>/`，回来的是可以直接上卡的数据。
       */
      "studio:importCastPack": async ({ dramaDir }) => {
        const workspace = this.requireWorkspace();
        const win = d.window();
        if (win) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
        }
        /* 文件夹和 zip 同一个对话框里选：选中的是目录就递归读，是文件就当 zip 解。
           两个分开做入口只会让用户先猜自己该点哪个。 */
        const options = {
          properties: ["openFile" as const, "openDirectory" as const],
          title: "选择一个角色包（zip 或文件夹）",
          filters: [{ name: "角色包", extensions: ["zip"] }],
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        const source = res.filePaths[0];
        if (res.canceled || source === undefined) {
          return { canceled: true, roles: [], scriptText: null, scriptName: null, warnings: [] };
        }
        try {
          const packed = await importCastPack(workspace, source, dramaDir);
          d.log.info(`studio:importCastPack: ${packed.roles.length} roles, ${packed.warnings.length} warnings`);
          return { canceled: false, ...packed };
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          d.log.error(`studio:importCastPack failed: ${error}`);
          return { canceled: false, roles: [], scriptText: null, scriptName: null, warnings: [], error };
        }
      },
      /** 项目包导入：剧本 / 封面 / 角色 / 场景 / 道具 / 设定一次读进来。 */
      "studio:importProjectPack": async ({ dramaDir }) => {
        const workspace = this.requireWorkspace();
        const win = d.window();
        if (win) {
          if (!win.isVisible()) win.show();
          if (!win.isFocused()) win.focus();
        }
        const options = {
          properties: ["openFile" as const, "openDirectory" as const],
          title: "选择一个项目包（zip 或文件夹）",
          filters: [{ name: "项目包", extensions: ["zip"] }],
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        const source = res.filePaths[0];
        if (res.canceled || source === undefined) return emptyProjectPack(true);
        return runProjectPack(workspace, source, d.log, dramaDir);
      },
      /** 拖进输入卡 / 粘进来的 zip：没有磁盘路径，字节落到临时目录再走同一套解包。 */
      "studio:importPackFiles": async ({ files, dramaDir }) => {
        const workspace = this.requireWorkspace();
        const list = Array.isArray(files)
          ? files.filter((f) => typeof f?.dataBase64 === "string" && f.dataBase64 !== "")
          : [];
        if (list.length === 0) return emptyProjectPack(true);
        /* 临时目录用完就删，不把解出来的图留在系统垃圾里。 */
        const tmp = await fs.promises.mkdtemp(path.join(tmpdir(), "laji-pack-"));
        try {
          let source: string | null = null;
          for (const f of list) {
            const target = path.join(tmp, path.basename(f.name) || "pack.zip");
            const body = f.dataBase64.replace(/^data:[^,]*,/, "");
            await fs.promises.writeFile(target, Buffer.from(body, "base64"));
            if (source === null) source = target;
          }
          if (source === null) return emptyProjectPack(true);
          return await runProjectPack(workspace, source, d.log, dramaDir);
        } finally {
          await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        }
      },
      /**
       * 创造模式的「生成」：工作台自己出片，不经用户会话。
       *
       * 用户的 key 已经在进程环境里（`hydrateUserApiKeyEnv`），这里只负责跑 job 和落盘，
       * 不碰模型选择、不拼提示词——参数怎么来就怎么传，工作台上的时长/画幅因此是真的。
       */
      "studio:generate": async (raw) => {
        const workspace = this.requireWorkspace();
        /* 产物按剧分开：`产物/<名称-id>/studio-<时间戳>.png`。
           调用方给了 filename 就尊重它（导出到指定位置时用得上）。 */
        const scopeDir = (raw.dramaDir ?? "").trim();
        const p =
          scopeDir === "" || (raw.filename ?? "").trim() !== ""
            ? raw
            : {
                ...raw,
                filename: `产物/${scopeDir.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_")}/studio-${Date.now().toString(36)}`,
              };
        const wanted = (p.jobId ?? "").trim();
        const jobId = wanted !== "" ? wanted : `studio-${Date.now().toString(36)}`;
        const gate = new AbortController();
        studioJobs.set(jobId, gate);
        const startedAt = Date.now();
        const kind = p.kind === "image" ? "image" : "video";
        const queue = await this.studioQueueFor(workspace);
        let running = false;
        // 本地同步接口一跑就是几分钟，中间一声不响才叫「点了没用」：
        // 每秒把「已经跑了多久」推回界面，卡片上的计时就有东西可画。
        const beat = setInterval(() => {
          const ahead = queue.snapshot().queued.length - (running ? 0 : 1);
          const stage = running
            ? kind === "image"
              ? "绘制中"
              : "渲染中"
            : `排队中（前面还有 ${Math.max(0, ahead)} 单）`;
          this.pushDesktop({ type: "studio:progress", jobId, stage, elapsedMs: Date.now() - startedAt });
        }, 1000);
        /* 一单的结局既写账本也往外推：账本是刷新/重开后的兜底，事件是当场接上的那一路。
           只靠事件，恰好在刷新那一秒跑完的会漏；只靠账本，界面得等到下一次轮询才亮。 */
        const finish = async (rec: Omit<StudioResultRecord, "at">) => {
          await recordStudioResult(workspace, rec).catch(() => undefined);
          this.pushDesktop({ type: "studio:result", ...rec });
        };
        try {
          // 进队：同一块显存上严格串行，前一单没结束就不会开跑。
          const res = await queue.run(jobId, kind, kind === "image" ? 1 : framesFor(p.duration ?? 5), async () => {
            running = true;
            return studioGenerate(workspace, p, process.env, fetch, undefined, gate.signal);
          });
          if (res === undefined) {
            /* 被取消的单也要记账：不然重进对话只看到「中断」，不知道是自己停的。 */
            await finish({ jobId, ok: false, canceled: true, error: "已取消" });
            return { ok: false, canceled: true, error: "已取消", jobId };
          }
          d.log.info(
            res.canceled === true
              ? `studio ${kind} canceled after ${res.elapsedMs ?? 0}ms`
              : res.ok
                ? `studio ${kind} -> ${res.relPath} (${res.bytes ?? 0} bytes, ${res.elapsedMs ?? 0}ms)`
                : `studio ${kind} failed: ${res.error}`,
          );
          await finish({
            jobId,
            ok: res.ok === true,
            ...(res.relPath === undefined ? {} : { relPath: res.relPath }),
            ...(res.bytes === undefined ? {} : { bytes: res.bytes }),
            ...(res.elapsedMs === undefined ? {} : { elapsedMs: res.elapsedMs }),
            ...(res.actualSecs === undefined ? {} : { actualSecs: res.actualSecs }),
            ...(res.note === undefined ? {} : { note: res.note }),
            ...(res.error === undefined ? {} : { error: res.error }),
            ...(res.canceled === true ? { canceled: true } : {}),
          });
          return { ...res, jobId };
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          await finish({ jobId, ok: false, error });
          throw e;
        } finally {
          clearInterval(beat);
          studioJobs.delete(jobId);
        }
      },
      /**
       * 关键帧：一镜先出首帧/尾帧两张图。
       *
       * 已经出过的会跳过，所以界面可以反复调，只补缺的那张；单张失败不影响其余。
       */
      "studio:keyframes": async (p) => {
        const workspace = this.requireWorkspace();
        const jobId = (p.jobId ?? "").trim() || `kf-${Date.now().toString(36)}`;
        const gate = new AbortController();
        studioJobs.set(jobId, gate);
        try {
          const out = await drawKeyframes(
            workspace,
            p.shots,
            {
              ...(p.style === undefined ? {} : { style: p.style }),
              ...(p.model === undefined ? {} : { model: p.model }),
              ...(p.resolution === undefined ? {} : { resolution: p.resolution }),
              ...(p.aspectRatio === undefined ? {} : { aspectRatio: p.aspectRatio }),
              ...(p.refs === undefined ? {} : { refs: p.refs }),
              signal: gate.signal,
            },
            process.env,
          );
          d.log.info(`studio keyframes: ${out.done.length} 镜，失败 ${out.failed.length} 张`);
          return out;
        } finally {
          studioJobs.delete(jobId);
        }
      },
      /**
       * 局部重拍：抽一帧 → 按指令重画 → （有蒙版就）只贴回选区。
       *
       * 只产出「一张可以当首帧的新图」；重跑视频由界面拿着 `composedRel` 走原来的
       * 生成链路，新产物落成这一镜的新 take，旧成片不会被覆盖。
       */
      "studio:reframe": async (p) => {
        const workspace = this.requireWorkspace();
        const out = await reframeShot(workspace, p, process.env);
        d.log.info(
          out.ok
            ? `studio reframe ${p.shotId}: frame=${out.frameRel ?? "-"} composed=${out.composedRel ?? "-"}`
            : `studio reframe ${p.shotId} failed: ${out.error}`,
        );
        return out;
      },
      "studio:concat": async (p) => {
        const workspace = this.requireWorkspace();
        const out = await concatShots(workspace, p ?? {}, process.env);
        if (out.ok) {
          d.log.info(`studio concat: ${out.parts} 镜 → ${out.relPath} (${out.bytes} bytes)`);
        } else {
          d.log.info(`studio concat failed: ${out.error}`);
        }
        return out;
      },
      /**
       * 一句台词合成一条配音，落到 `配音/<名字>.flac`。
       *
       * 和镜头解耦：这句要几秒就几秒，成片拼接时再按镜混成一条对白轨。
       */
      "studio:tts": async (p) => {
        const params = (p ?? {}) as {
          text?: string;
          voiceRel?: string;
          name?: string;
          emoText?: string;
          unloadModel?: boolean;
        };
        const out = await ttsToWorkspace(
          this.requireWorkspace(),
          {
            text: params.text ?? "",
            voiceRel: params.voiceRel ?? "",
            name: params.name ?? `配音-${Date.now().toString(36)}`,
            ...(params.emoText === undefined ? {} : { emoText: params.emoText }),
            ...(params.unloadModel === true ? { unloadModel: true } : {}),
          },
          process.env,
        );
        d.log.info(
          out.ok ? `studio tts -> ${out.relPath}` : `studio tts failed: ${out.error}`,
        );
        return out.ok ? { ok: true, relPath: out.relPath } : { ok: false, error: out.error };
      },
      /** 队列快照：前面还几个、ETA 多久。界面拿它算「还剩约 X 分」。传 action 就是按住/放开队列。 */
      "studio:queue": async (p) => {
        const queue = await this.studioQueueFor(this.requireWorkspace());
        if (p?.action === "pause") queue.pause();
        else if (p?.action === "resume") queue.resume();
        return queue.snapshot();
      },
      /** 现在还在断的生成单：界面切回对话时用它分辨「真在跑」和「假 running」。 */
      "studio:active": () => [...studioJobs.keys()],
      /** 结局账本：刷新丢了返回值的那几单，按 jobId 把已落盘的成片认回来。 */
      "studio:results": async () => readStudioResults(this.requireWorkspace()),
      /** 停掉一次生成：断请求、停心跳。已经落盘的产物不动。 */
      "studio:cancel": async ({ jobId }) => {
        const gate = studioJobs.get(jobId);
        if (gate === undefined) return { ok: true, canceled: false };
        gate.abort();
        await this.studioQueueFor(this.requireWorkspace())
          .then((q) => q.cancel(jobId))
          .catch(() => undefined);
        return { ok: true, canceled: true };
      },
      "secrets:status": () => d.secrets.status(),
      "secrets:modelKeyStatus": ({ modelIds }) => {
        const out: Record<string, boolean> = {};
        for (const id of modelIds) {
          out[id] = d.modelKeyPresent(id);
        }
        return out;
      },
      "secrets:setModelApiKey": async ({ modelId, apiKey }) => {
        d.secrets.setModelApiKey(modelId, apiKey.trim());
        d.log.info(apiKey.trim() === "" ? `model key removed (${modelId})` : `model key stored (${modelId})`);
        d.syncModelProfiles();
        await applyDaemonConfigReload(d.daemon, d.log, `model key (${modelId})`);
        // reload 可能重启了 daemon（旧二进制），重启后的内存表是空的 → 这里补推。
        await pushDaemonModelKey(d.daemon, d.secrets, d.log, modelId);
        return d.modelKeyPresent(modelId);
      },
      "secrets:setApiKey": async ({ apiKey }) => {
        const trimmed = apiKey.trim();
        d.secrets.setApiKey(trimmed);
        d.log.info(trimmed === "" ? "API key removed" : "API key stored (encrypted)");
        if (trimmed !== "") {
          d.syncModelProfiles();
          await applyDaemonConfigReload(d.daemon, d.log, "global api key");
          await pushDaemonModelKey(d.daemon, d.secrets, d.log, "");
        }
        return d.secrets.status();
      },
      "daemon:connection": () => d.daemon.connection,
      "daemon:restart": async () => {
        await d.daemon.restart();
        const connection = d.daemon.connection;
        this.postSession({ type: "connection", connection });
        return connection;
      },
      "daemon:reconnect": async () => {
        await d.daemon.recoverConnection();
        const connection = d.daemon.connection;
        this.postSession({ type: "connection", connection });
        return connection;
      },
      "daemon:tools": async () => {
        const client = await d.daemon.ensureClient();
        const res = await client.listTools();
        return { tools: res.tools ?? [], mcpServers: res.mcp_servers ?? [] };
      },
      "daemon:indexStatus": async () => this.indexView((c) => c.indexStatus(this.requireWorkspace())),
      "daemon:rebuildIndex": async () => this.indexView(async (c) => (await c.rebuildIndex(this.requireWorkspace())).status),
      "terminal:profiles": () => d.terminals.profiles(),
      "terminal:create": ({ cols, rows, profileId }) => d.terminals.create(this.requireWorkspace(), cols, rows, profileId),
      "terminal:write": ({ id, data }) => {
        d.terminals.write(id, data);
        return null;
      },
      "terminal:resize": ({ id, cols, rows }) => {
        d.terminals.resize(id, cols, rows);
        return null;
      },
      "terminal:kill": ({ id }) => {
        d.terminals.kill(id);
        return null;
      },
      "editor:context": ({ editor }) => {
        d.controller.setEditorContext(editor);
        return null;
      },
      "complete:request": async ({ path: rel, line, column, prefix, suffix }) => {
        const root = this.requireWorkspace();
        const client = await d.daemon.ensureClient();
        const res = await client.complete({
          workspace_root: root,
          path: rel.replace(/\\/g, "/"),
          line,
          column,
          prefix,
          suffix,
        });
        return { text: res.text ?? "" };
      },
      "session:setMode": ({ mode }) => {
        d.controller.setMode(mode);
        return null;
      },
      "updater:check": () => d.updater.check(),
      "updater:download": () => d.updater.download(),
      "updater:pause": () => d.updater.pause(),
      "updater:resume": () => d.updater.resume(),
      "updater:cancel": () => d.updater.cancel(),
      "updater:install": () => {
        d.updater.install();
        return null;
      },
      "announcements:list": () => d.announcements.list(),
      "shell:openExternal": async ({ url }) => {
        await shell.openExternal(url);
        return true;
      },
      "webPreview:open": ({ id, url, ...bounds }) => {
        const win = d.window();
        return win !== null && !win.isDestroyed() && this.webPreview.open(win, id, url, bounds);
      },
      "webPreview:resize": ({ id, ...bounds }) => this.webPreview.resize(id, bounds),
      "webPreview:command": ({ id, action }) => this.webPreview.command(id, action),
      "shell:openPath": async ({ path: p }) => {
        const err = await shell.openPath(p);
        if (err !== "") throw new Error(err);
        return true;
      },
      "editor:open": async ({ workspace, forceNew, sessionRootRunId }) => {
        const key = workspacePathKey(workspace);
        const alreadyOpen = this.listOpenEditorWorkspaces().some((p) => workspacePathKey(p) === key);
        // Reuse when this workspace already has an editor; only spawn when none exists
        // (VS Code `--reuse-window` is a no-op if every workbench window was closed).
        // Context menu passes forceNew so a closed workbench still relaunches.
        await this.openEditorWorkspace(workspace, undefined, {
          newWindow: forceNew === true ? true : !alreadyOpen,
          sessionRootRunId: typeof sessionRootRunId === "string" ? sessionRootRunId : null,
        });
        return null;
      },
      "editor:openFile": async ({ workspace, relPath, line }) => {
        await this.openEditorWorkspace(workspace, { relPath, line });
        return null;
      },
      "editor:focus": async ({ workspace, sessionRootRunId }) => {
        await this.openEditorWorkspace(workspace, undefined, {
          newWindow: false,
          sessionRootRunId: typeof sessionRootRunId === "string" ? sessionRootRunId : null,
        });
        return null;
      },
      "editor:list": async () => ({ workspaces: this.listOpenEditorWorkspaces() }),
      "agent:focus": ({ workspace }) => {
        if (workspace && !this.openWorkspace(workspace)) {
          throw new Error("cancel the current run before switching workspaces");
        }
        this.focusAgentWindow();
        return null;
      },
      "window:focusAgent": async () => {
        this.focusAgentWindow();
        return null;
      },
      "worktree:resolve": async ({ sessionRootRunId }) => ({
        path: await resolveSessionWorktree(d.appInfo().userDataDir, sessionRootRunId),
      }),
      "worktree:available": ({ workspaceRoot }) => canCreateSessionWorktree(workspaceRoot),
      "worktree:create": async ({ workspaceRoot }) => {
        const created = await createSessionWorktree({
          repoRoot: workspaceRoot,
          userDataDir: d.appInfo().userDataDir,
        });
        return created.ok ? { ok: true, path: created.record.path } : { ok: false, reason: created.reason };
      },
      "worktree:bind": async ({ workspaceRoot, sessionRootRunId }) => {
        await bindSessionWorktree(d.appInfo().userDataDir, workspaceRoot, sessionRootRunId);
        return null;
      },
      "worktree:remove": async ({ path }) => {
        await removeSessionWorktree(d.appInfo().userDataDir, path);
        return null;
      },
      "worktree:openWindow": async ({ sessionRootRunId }) => {
        const path = await resolveSessionWorktree(d.appInfo().userDataDir, sessionRootRunId);
        if (path === null) throw new Error("worktree_not_found");
        await this.openEditorWorkspace(path);
        return null;
      },
      /**
       * 工作台生字：一次 chat/completions 往返，整段返回，不做流式。
       *
       * 模型从工作台模型池里挑（「文本」那一档的选中项），密钥先查这条模型自己的
       * secret 槽，查不到再落全局 key——所以内置云端项不用单独填钥匙。
       */
      "studio:chat": async ({ messages, modelId }) => {
        const file = readWorkbenchModels(d.appInfo().userDataDir);
        const picked = modelId?.trim() ? workbenchModelById(file, modelId.trim()) : selectedModelOf(file, "text");
        if (picked === undefined || picked.kind !== "text") {
          return {
            ok: false,
            error: "还没有可用的文本模型：设置 → 模型 → 添加模型 → 用途选「文本」",
            elapsedMs: 0,
          };
        }
        const own = d.secrets.modelApiKey(picked.id)?.trim() ?? "";
        const apiKey = own !== "" ? own : (d.secrets.apiKey() ?? "");
        return studioChat({ model: picked.model, baseUrl: picked.baseUrl, apiKey, messages });
      },
      "model:probe": async ({ request }) => {
        let apiKey = request.apiKey.trim();
        if (apiKey === "" && request.secretModelId?.trim()) {
          apiKey = d.secrets.modelApiKey(request.secretModelId.trim())?.trim() ?? "";
        }
        if (apiKey === "") {
          apiKey = resolveDaemonApiKey(d.secrets) ?? "";
        }
        const result = await probeModelProvider({ ...request, apiKey });
        d.log.info(`model probe ${request.provider} ${result.endpoint}: ${result.ok ? `ok (${result.models.length} models, ${result.latencyMs} ms)` : `${result.reason} ${result.detail}`}`);
        return result;
      },
      "models:catalog": async () => {
        const client = await d.daemon.ensureClient();
        return client.listModelProfiles();
      },
      "models:sendGuard": ({ modelId }) => d.controller.checkSendModel(modelId),
      "usage:report": ({ query }) => this.usageReport(query),
      "automation:jobs:list": () => {
        const jobs = this.deps.scheduledJobs.list();
        return { stored: jobs !== null, jobs: jobs ?? [] };
      },
      "automation:jobs:save": ({ jobs }) => {
        const parsed = parseScheduledJobsFile(JSON.stringify({ jobs }));
        this.deps.scheduledJobs.save(parsed ?? []);
        return null;
      },
      "automation:fires:reconcile": async () => {
        const d = this.deps;
        const client = await d.daemon.ensureClient();
        await reconcileScheduledJobFires(d.scheduledJobs, client);
        return { jobs: d.scheduledJobs.list() ?? [] };
      },
      "automation:runs:hide": ({ runId }) => {
        this.deps.scheduledJobs.pinRun(runId);
        return null;
      },
      "automation:fire:patch": ({ jobId, fireId, status, label, duration, note, runId }) => {
        this.deps.scheduledJobs.patchFire(jobId, fireId, {
          status,
          ...(label !== undefined ? { label } : {}),
          ...(duration !== undefined ? { duration } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(runId !== undefined ? { runId } : {}),
        });
        return null;
      },
      "mcp:list": () => this.mcpListInternal(),
      "mcp:reload": async ({ name, authorize }) => {
        const client = await d.daemon.ensureClient();
        const call = async () => {
          const res = await client.reloadMcpServer(name, { authorize: authorize ?? false });
          d.log.info(`mcp ${name} reloaded: state=${String(res.server?.state ?? "?")} authorize=${authorize ?? false} +${res.tools_added?.length ?? 0} -${res.tools_removed?.length ?? 0}`);
          return { server: res.server ?? null, tools_added: res.tools_added ?? [], tools_removed: res.tools_removed ?? [] };
        };
        try {
          return await call();
        } catch (e) {
          // The registry knows this name but the daemon does not: its config.toml block is missing
          // (external edit / failed sync). Re-sync from the registry, reload, then retry once.
          const missing = e instanceof Error && e.message.includes("unknown mcp server");
          if (!missing || !d.mcpCustom.resyncToConfig(name)) throw e;
          d.log.info(`mcp ${name} missing from daemon config; re-synced from mcp-custom.json`);
          await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp resync ${name}`);
          return await call();
        }
      },
      "mcp:logout": async ({ name }) => {
        const client = await d.daemon.ensureClient();
        const res = await client.logoutMcpServer(name);
        d.log.info(`mcp ${name} logged out: state=${String(res.server?.state ?? "?")}`);
        return { server: res.server ?? null };
      },
      "mcp:config": () => d.mcpConfig.read(),
      "mcp:addServer": async ({ form }) => {
        const res = d.mcpConfig.addServer(form);
        d.log.info(`mcp server ${form.name} ${res.changed ? "replaced" : "added"} in ${res.path}${res.backupPath ? ` (backup ${res.backupPath})` : ""}`);
        if (res.changed) await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp add ${form.name}`);
        return res;
      },
      "mcp:removeServer": async ({ name }) => {
        const res = d.mcpConfig.removeServer(name);
        d.log.info(`mcp server ${name} ${res.changed ? "removed from" : "not found in"} ${res.path}`);
        if (res.changed) await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp remove ${name}`);
        return res;
      },
      "mcp:customList": () => d.mcpCustom.list(),
      "mcp:customSave": async ({ text, previousName }) => {
        const res = d.mcpCustom.saveJson(text, previousName);
        d.log.info(`mcp custom ${res.name} saved (disabled=${res.disabled}) store=${res.storePath}`);
        if (res.needsRestart) await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp custom ${res.name}`);
        return res;
      },
      "mcp:customSaveDocument": async ({ text }) => {
        const res = d.mcpCustom.saveDocument(text);
        d.log.info(`mcp custom document saved (changed=${res.changedNames?.length ?? 0}) store=${res.storePath}`);
        if (res.needsRestart) await applyDaemonConfigReloadSafe(d.daemon, d.log, "mcp custom document");
        return res;
      },
      "mcp:customDelete": async ({ name }) => {
        const res = d.mcpCustom.remove(name);
        d.log.info(`mcp custom ${name} deleted from ${res.storePath}`);
        if (res.needsRestart) await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp custom delete ${name}`);
        return res;
      },
      "mcp:setDisabledTools": async ({ name, disabledTools }) => {
        const res = d.mcpCustom.setDisabledTools(name, disabledTools);
        d.log.info(`mcp ${name} disabled_tools=${disabledTools.length}`);
        await applyDaemonConfigReloadSafe(d.daemon, d.log, `mcp tools ${name}`);
        return res;
      },
      "skills:list": () => this.skillsList(),
      "skills:market": ({ refresh }) => d.skills.market(Boolean(refresh)),
      "skills:install": async ({ id, scope, workspaces }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = await d.skills.installFromMarket(id, scope, ws);
        d.log.info(`skill ${res.name} installed from market (${scope}) → ${res.path}`);
        if (Array.isArray(workspaces) && workspaces.length > 0) {
          this.bindSkillToWorkspaces(res.name, "add", undefined, workspaces);
        } else if (res.isNew) this.bindSkillToWorkspaces(res.name, "add");
        return res;
      },
      "skills:uninstall": ({ name }) => {
        const res = d.skills.uninstall(name);
        d.log.info(`skill ${name} uninstalled`);
        return res;
      },
      "skills:toggle": ({ name, scope, enabled }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = d.skills.toggle(name, scope, enabled);
        d.log.info(`skill ${scope}:${name} enabled=${enabled}`);
        return res;
      },
      "skills:save": ({ text, scope, previousName }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = d.skills.save(text, scope, ws, previousName);
        d.log.info(`skill ${res.name} saved (${scope}) → ${res.path}`);
        if (previousName) this.bindSkillToWorkspaces(res.name, "migrate", previousName);
        else if (res.isNew) this.bindSkillToWorkspaces(res.name, "add");
        return res;
      },
      "skills:read": ({ name, scope }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        return d.skills.readContent(name, scope, ws);
      },
      "skills:readMarketBody": ({ id }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        return d.skills.readMarketBody(id, ws);
      },
      "skills:packContents": ({ id }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        return d.skills.packContents(id, ws);
      },
      "skills:readPackFile": ({ id, rel }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        return d.skills.readPackFile(id, rel, ws);
      },
      "skills:sourcesList": () => d.skills.listSources(),
      "skills:sourcesSave": ({ sources }) => {
        const res = d.skills.saveSources(sources);
        d.log.info(`skillhub sources saved: user rows=${sources.length}`);
        return res;
      },
      "skills:syncAll": async () => {
        d.log.info("skillhub sync-all started");
        const res = await d.skills.syncAllLocal();
        d.log.info(`skillhub sync-all done ok=${res.ok} failed=${res.failed.length} total=${res.total}`);
        return res;
      },
      "skills:delete": ({ name, scope }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = d.skills.delete(name, scope, ws);
        d.log.info(`skill ${scope}:${name} deleted`);
        return res;
      },
      "skills:pickUpload": async () => {
        const win = d.window();
        const options = {
          properties: ["openDirectory" as const],
          title: "Select skill folder (must contain SKILL.md)",
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "skills:upload": ({ sourcePath, scope }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = d.skills.upload(sourcePath, scope, ws);
        d.log.info(`skill uploaded ${res.name} (${scope}) from ${sourcePath}`);
        if (res.isNew) this.bindSkillToWorkspaces(res.name, "add");
        return res;
      },
      "skills:downloadTemplate": async () => {
        const root = d.skills.templatesRoot();
        if (!root) {
          // Templates are dev/packaged assets; a stripped build legitimately has none.
          d.log.warn("skill templates unavailable: no pack directory resolved");
          return null;
        }
        // Native save-as: the user picks where the zip lands (Downloads by default).
        // 技能包是目录形态（SKILL.md + references/ + assets/ + scripts/），单文件另存
        // 承载不了它，所以导出整个模板目录的 zip。
        const win = d.window();
        const options = {
          title: "Save skill templates (.zip)",
          defaultPath: path.join(app.getPath("downloads"), "Laji-技能模板.zip"),
          filters: [{ name: "Zip", extensions: ["zip"] }],
        };
        const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        if (res.canceled || !res.filePath) return { canceled: true as const };
        const downloaded = zipSkillTemplates(root, res.filePath);
        d.log.info(
          `skill templates zipped packs=${downloaded.packs.length} file=${downloaded.file} (src=${root})`,
        );
        // Reveal the archive in its folder: the user's next step is unpacking it, not reading a toast.
        shell.showItemInFolder(downloaded.file);
        return downloaded;
      },
      "plugins:market": ({ refresh }) => d.plugins.market(Boolean(refresh)),
      "plugins:marketPage": (q) => d.plugins.marketPage(q),
      "plugins:sourcesList": () => d.plugins.listSources(),
      "plugins:sourcesSave": ({ sources }) => {
        const res = d.plugins.saveSources(sources);
        d.log.info(`pluginhub sources saved: user rows=${sources.length}`);
        return res;
      },
      "plugins:list": () => d.plugins.list(),
      "plugins:readContribution": ({ id, kind, name, ref }) => d.plugins.readContribution(id, kind, name, ref),
      "plugins:workbench": () => d.plugins.visualPlugins(),
      "plugins:trustWorkbench": ({ id, trusted, skin }) => d.plugins.trustWorkbench(id, Boolean(trusted), skin),
      "plugins:install": async ({ id, skin }) => {
        // 依赖安装可能跑几分钟：把每一步推给工坊的安装弹框，别让按钮干转。
        const push = (ev: {
          phase: "start" | "step" | "done" | "failed";
          dep?: { id: string; label: string; phase: "detect" | "install" | "verify" | "ready" | "failed"; detail?: string };
          error?: string;
          needsRestart?: boolean;
        }) => this.pushDesktop({ type: "pluginInstall", id, op: "install", ...ev });
        // DependencyProgress 用 `dep` 指依赖 id，事件里叫 `id`，转一道。
        const onProgress = (p: { dep: string; label: string; phase: "detect" | "install" | "verify" | "ready" | "failed"; detail?: string }) =>
          push({ phase: "step", dep: { id: p.dep, label: p.label, phase: p.phase, ...(p.detail !== undefined ? { detail: p.detail } : {}) } });
        push({ phase: "start" });
        try {
          // 覆盖安装要重写插件目录里的 exe/dll；旧版本若还在跑（桌宠这类常驻程序），
          // Windows 直接给 EBUSY 并把整次安装失败掉。先停开旧的并等它退出，装完
          // `pluginApps.sync()` 会用新目录重新拉起。
          await d.pluginApps.stopPluginAndWait(id);
          const res = await d.plugins.install(id, skin, { onProgress });
          d.log.info(`plugin ${id} installed enabled=${res.enabled}`);
          if (res.needsRestart) await applyDaemonConfigReload(d.daemon, d.log, `plugin install ${id}`);
          await connectPluginMcp(id);
          d.refreshPetExe?.();
          d.pluginApps.sync();
          push({ phase: "done", needsRestart: res.needsRestart });
          return res;
        } catch (e) {
          push({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      },
      "plugins:probe": async ({ ids }) => {
        const results = await d.plugins.probeMarket(ids);
        d.log.info(`plugin market probe: ${results.filter((r) => r.ok).length}/${results.length} installable`);
        return { results };
      },
      "plugins:releaseInfo": ({ owner, repo, tag, asset }) => d.plugins.releaseInfo({ owner, repo, tag, asset }),
      "plugins:enable": async ({ id, installDeps }) => {
        // 开关默认只把已备好的贡献挂回去：没人点「安装依赖」就不跑安装器，也就不该
        // 弹进度弹框（那会让人以为“禁用/启用＝重装”）。
        const wantsDeps = installDeps === true;
        const push = (ev: {
          phase: "start" | "step" | "done" | "failed";
          dep?: { id: string; label: string; phase: "detect" | "install" | "verify" | "ready" | "failed"; detail?: string };
          error?: string;
          needsRestart?: boolean;
        }) => this.pushDesktop({ type: "pluginInstall", id, op: "enable", ...ev });
        // DependencyProgress 用 `dep` 指依赖 id，事件里叫 `id`，转一道。
        const onProgress = (p: { dep: string; label: string; phase: "detect" | "install" | "verify" | "ready" | "failed"; detail?: string }) =>
          push({ phase: "step", dep: { id: p.dep, label: p.label, phase: p.phase, ...(p.detail !== undefined ? { detail: p.detail } : {}) } });
        if (wantsDeps) push({ phase: "start" });
        try {
          const res = await d.plugins.enable(id, { onProgress, installDeps: wantsDeps });
          if (res.needsRestart) await applyDaemonConfigReload(d.daemon, d.log, `plugin enable ${id}`);
          await connectPluginMcp(id);
          d.refreshPetExe?.();
          d.pluginApps.sync();
          if (wantsDeps) push({ phase: "done", needsRestart: res.needsRestart });
          return res;
        } catch (e) {
          if (wantsDeps) push({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      },
      "plugins:disable": async ({ id }) => {
        const res = d.plugins.disable(id);
        if (res.needsRestart) await applyDaemonConfigReload(d.daemon, d.log, `plugin disable ${id}`);
        d.pluginApps.stopPlugin(id);
        return res;
      },
      "plugins:uninstall": async ({ id }) => {
        // 先停掉插件自己的长驻程序并等它退出：它们以插件目录为 `cwd` 运行，Windows 上
        // 「目录是别人的工作目录」会让随后删目录的 `rmdir` 返回共享冲突（EPERM）。
        await d.pluginApps.stopPluginAndWait(id);
        const res = d.plugins.uninstall(id);
        if (res.needsRestart) await applyDaemonConfigReload(d.daemon, d.log, `plugin uninstall ${id}`);
        d.pluginApps.stopPlugin(id);
        if (res.leftoverPath !== undefined) {
          d.log.warn(`plugin ${id} uninstalled but directory stayed: ${res.leftoverPath} (${res.leftoverError ?? "?"})`);
        }
        return res;
      },
      "plugins:pickInstall": async () => {
        const win = d.window();
        const options = {
          properties: ["openDirectory" as const],
          title: "Select plugin pack directory",
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "plugins:installPath": async ({ sourcePath, skin }) => {
        const res = await d.plugins.installFromPath(sourcePath, skin);
        d.log.info(`plugin sideloaded from ${sourcePath} id=${res.id}`);
        if (res.needsRestart) await applyDaemonConfigReload(d.daemon, d.log, `plugin sideload ${res.id}`);
        d.refreshPetExe?.();
        d.pluginApps.sync();
        return res;
      },
      "plugins:openStandalone": ({ id, standaloneId }) => {
        const res = d.plugins.openStandalone(id, standaloneId);
        d.log.info(`plugin ${id} standalone client launched: ${res.executable}`);
        return res;
      },
      "plugins:webExtensions": async () => d.plugins.listWebExtensions(),
      "plugins:webExtFailed": async ({ id, reason }) => {
        d.plugins.markWebExtensionFailed(id, reason);
        // No restart: the renderer already gave up on it this session, and the
        // flag only changes what the *next* boot loads.
        return { ok: true };
      },
      "plugins:runtime": async () => {
        const client = await d.daemon.ensureClient();
        const view = await client.listPlugins();
        if (!view) return null;
        return {
          registryPath: view.registryPath,
          plugins: view.plugins.map((p) => ({
            id: p.id,
            version: p.version,
            path: p.path,
            enabled: p.enabled,
            skillCount: p.skillCount,
            mcpCount: p.mcpCount,
            ruleCount: p.ruleCount,
            workbenchCount: p.workbenchCount,
            contextLayerCount: p.contextLayerCount,
            expertCount: p.expertCount,
            introCount: 0,
          })),
        };
      },
      "experts:list": () => d.experts.list(),
      "experts:setActive": ({ id }) => d.experts.setActive(id),
      "experts:setEnabled": ({ id, enabled }) => d.experts.setEnabled(id, enabled),
      "experts:read": ({ id }) => d.experts.read(id),
      "experts:save": ({ text, previousId }) => d.experts.save(text, previousId),
      "experts:delete": ({ id }) => d.experts.delete(id),
      "experts:market": ({ refresh }) => d.experts.market(Boolean(refresh)),
      "experts:install": ({ id }) => d.experts.installFromMarket(id),
      "experts:readMarketBody": ({ id }) => d.experts.readMarketBody(id),
      "experts:readBin": ({ id, rel }) => d.experts.readBin(id, rel),
      "experts:readSkill": ({ id, name }) => d.experts.readSkill(id, name),
      "experts:pickUpload": async () => {
        const win = d.window();
        const options = {
          properties: ["openFile" as const, "openDirectory" as const],
          filters: [{ name: "Expert pack", extensions: ["zip"] }],
          title: "Select expert pack folder or .zip (must contain metadata.json)",
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "experts:precheckUpload": ({ sourcePath }) => d.experts.precheckUpload(sourcePath),
      "experts:upload": ({ sourcePath, confirmOverwrite }) => {
        const res = d.experts.upload(sourcePath, confirmOverwrite === true);
        d.log.info(`expert uploaded id=${res.id} from ${sourcePath} (overwrite=${confirmOverwrite === true})`);
        return res;
      },
      "experts:templates": () => listExpertTemplates(d.experts.templatesRoot()),
      "experts:downloadTemplates": async () => {
        const root = d.experts.templatesRoot();
        if (!root) {
          // Templates are dev/packaged assets; a stripped build legitimately has none.
          d.log.warn("expert templates unavailable: no pack directory resolved");
          return null;
        }
        // Native save-as: the user picks where the zip lands (Downloads by default).
        const win = d.window();
        const options = {
          title: "Save expert templates (.zip)",
          defaultPath: path.join(app.getPath("downloads"), "Laji-专家模板.zip"),
          filters: [{ name: "Zip", extensions: ["zip"] }],
        };
        const picked = win
          ? await dialog.showSaveDialog(win, options)
          : await dialog.showSaveDialog(options);
        if (picked.canceled || !picked.filePath) return { canceled: true as const };
        const res = zipExpertTemplates(root, picked.filePath);
        d.log.info(
          `expert templates zipped packs=${res.packs.length} file=${res.file} (src=${root})`,
        );
        // Reveal the archive in its folder: the user's next step is unpacking it, not reading a toast.
        shell.showItemInFolder(res.file);
        return res;
      },
      // ── 皮肤包（userData/skins/，zip 动态安装的 CSS 换肤层）──
      "skins:list": () => {
        const packs = listSkinPacks(app.getPath("userData"));
        syncPackSkinRegistry(packs);
        return packs;
      },
      "skins:readCss": ({ id }) => readSkinCss(app.getPath("userData"), id),
      "skins:preview": ({ id, file }) => readSkinPreview(app.getPath("userData"), id, file),
      "skins:background": ({ id, file }) => readSkinBackground(app.getPath("userData"), id, file),
      "skins:pickInstall": async () => {
        const win = d.window();
        const options = {
          properties: ["openFile" as const],
          filters: [{ name: "Skin pack", extensions: ["zip"] }],
          title: "选择皮肤包 .zip（根目录需含 skin.json + skin.css）",
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "skins:install": ({ sourcePath, name, dataBase64 }) => {
        // 粘贴 / 拿不到真实路径的拖入只给得到字节：先落到临时 zip，再走同一套解压校验，
        // 装完连临时目录一起删，`userData/skins/` 里不留中间产物。
        let tempDir: string | null = null;
        try {
          let from = sourcePath?.trim() ?? "";
          if (from === "") {
            const bytes = Buffer.from(dataBase64 ?? "", "base64");
            if (bytes.length === 0) throw new Error("皮肤包内容为空，读不到字节");
            const fileName = (name ?? "").trim();
            if (!/\.zip$/i.test(fileName)) throw new Error(`只支持 .zip 皮肤包，收到「${fileName || "未知文件"}」`);
            tempDir = fs.mkdtempSync(path.join(tmpdir(), "laji-skin-"));
            from = path.join(tempDir, "pack.zip");
            fs.writeFileSync(from, bytes);
          }
          const res = installSkinPack(app.getPath("userData"), from);
          syncPackSkinRegistry(undefined);
          d.log.info(`skin pack installed id=${res.id} replaced=${res.replaced} from ${tempDir === null ? from : "clipboard bytes"}`);
          return { ok: true as const, ...res };
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          d.log.warn(`skin pack install failed: ${error}`);
          return { ok: false as const, error };
        } finally {
          if (tempDir !== null) {
            try {
              fs.rmSync(tempDir, { recursive: true, force: true });
            } catch {
              /* 临时目录删不掉不影响安装结果 */
            }
          }
        }
      },
      "skins:delete": ({ id }) => {
        deleteSkinPack(app.getPath("userData"), id);
        syncPackSkinRegistry(undefined);
        d.log.info(`skin pack deleted id=${id}`);
        return listSkinPacks(app.getPath("userData"));
      },
      "skins:openFolder": () => {
        void shell.openPath(skinPacksRoot(app.getPath("userData")));
        return true;
      },
      // ── 用户壁纸库（userData/skin-wallpapers/）：自己上传的背景图，跨皮肤保留 ──
      "skins:wallpapers": () => listUserWallpapers(app.getPath("userData")),
      "skins:wallpaperUpload": async () => {
        const win = d.window();
        const options = {
          properties: ["openFile" as const, "multiSelections" as const],
          filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"] }],
          title: "选择壁纸图片（可多选，复制进壁纸库）",
        };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        if (res.canceled || res.filePaths.length === 0) return null;
        const imported = importUserWallpapers(app.getPath("userData"), res.filePaths);
        d.log.info(`wallpapers imported count=${imported.length} files=${imported.join(", ")}`);
        return imported;
      },
      "skins:wallpaper": ({ file }) => readUserWallpaper(app.getPath("userData"), file),
      "skins:wallpaperDelete": ({ file }) => {
        deleteUserWallpaper(app.getPath("userData"), file);
        return listUserWallpapers(app.getPath("userData"));
      },
      "memory:show": ({ workspace, excludeSessionRoot }) => {
        const ws =
          workspace?.trim() ||
          d.store.currentWorkspace?.path ||
          "";
        if (!ws.trim()) {
          return memoryShow(undefined, excludeSessionRoot);
        }
        return memoryShow(ws, excludeSessionRoot);
      },
      "memory:open": ({ path: filePath }) => memoryOpen(filePath),
      // Settings → 记忆 reads the STORE, not `.laji/memory.md`: that file is a one-way export view
      // rewritten on every run start / remember / session digest, so deleting a line there is undone.
      "memory:entries": async ({ workspace }) => {
        // No explicit workspace and none selected: report "unavailable" rather than throwing —
        // the panel is also reachable before a folder is opened.
        const ws = workspace.trim() || d.store.currentWorkspace?.path?.trim() || "";
        const empty: import("../shared/desktop-messages").MemoryEntriesView = {
          available: false,
          workspaceId: "",
          markdownPath: ws ? path.join(path.resolve(ws), ".laji", "memory.md") : "",
          backend: "",
          entries: [],
        };
        if (!ws) return empty;
        let client: DaemonClient;
        try {
          client = await d.daemon.ensureClient();
        } catch {
          return empty;
        }
        const res = await client.listMemory(ws);
        if (!res) return empty;
        return {
          available: true,
          workspaceId: res.workspace_id ?? "",
          markdownPath: res.markdown_path || empty.markdownPath,
          backend: res.backend ?? "",
          entries: (res.entries ?? []).map((e) => ({
            id: e.id,
            content: e.content,
            source: e.source,
            confidence: Number(e.confidence ?? 0) || 0,
            createdAtMs: Number(e.created_at_ms ?? 0) || 0,
            supersedes: e.supersedes ?? "",
            toolName: e.tool_name,
            toolCallId: e.tool_call_id,
          })),
        };
      },
      "memory:add": async ({ workspace, content }) => {
        const ws = workspace.trim() || this.requireWorkspace();
        const client = await d.daemon.ensureClient();
        return toMemoryWriteResult(await client.writeMemory(ws, content));
      },
      "memory:remove": async ({ workspace, id }) => {
        const ws = workspace.trim() || this.requireWorkspace();
        const client = await d.daemon.ensureClient();
        const r = await client.revokeMemory(ws, id);
        return { ok: Boolean(r.ok), outcome: "revoked", entryId: id, reason: r.reason ?? "" };
      },
      "memory:replace": async ({ workspace, id, content }) => {
        const ws = workspace.trim() || this.requireWorkspace();
        const client = await d.daemon.ensureClient();
        return toMemoryWriteResult(await client.supersedeMemory(ws, id, content));
      },
      /**
       * 挂起待裁决的候选事实（belief defer 队列）。
       *
       * 旧 daemon 没有该 RPC → `available: false`：页面少一张卡，而不是弹一个「不支持」的错误
       * ——这是纯增量信息，缺失不该让整个记忆页看起来坏了。
       */
      "memory:defers": async ({ workspace }) => {
        const ws = workspace.trim() || this.requireWorkspace();
        const empty: import("../shared/desktop-messages").MemoryDefersView = {
          available: false,
          workspaceId: "",
          defers: [],
        };
        if (!ws) return empty;
        let client: DaemonClient;
        try {
          client = await d.daemon.ensureClient();
        } catch {
          return empty;
        }
        const res = await client.listDeferredMemories(ws);
        if (!res) return empty;
        return {
          available: true,
          workspaceId: res.workspace_id ?? "",
          defers: (res.defers ?? []).map((x) => ({
            id: x.id,
            candidateContent: x.candidate_content,
            conflictsWithId: x.conflicts_with_id ?? "",
            conflictsWithContent: x.conflicts_with_content ?? "",
            reason: x.reason ?? "",
            createdAtMs: Number(x.created_at_ms ?? 0) || 0,
          })),
        };
      },
      /** 裁决一条挂起项：采纳候选或维持旧条目（幂等；已裁决过 → ok=false, outcome=stale）。 */
      "memory:resolveDefer": async ({ workspace, id, accept }) => {
        const ws = workspace.trim() || this.requireWorkspace();
        const client = await d.daemon.ensureClient();
        const r = await client.resolveDeferredMemory(ws, id, accept);
        return {
          ok: Boolean(r.ok),
          outcome: r.ok ? (accept ? "accepted" : "dismissed") : "stale",
          entryId: r.entry_id ?? "",
          reason: r.reason ?? "",
        };
      },
      // Global memory (`data_dir/memory.md`) is a plain user file — nothing re-exports it from the
      // store, so writing it directly is the correct mechanism (same as `laji memory edit --global`).
      "memory:saveGlobal": async ({ text }) => {
        const p = globalMemoryPath();
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const body = text.trim() === "" ? "" : text.endsWith("\n") ? text : `${text}\n`;
        fs.writeFileSync(p, body, "utf8");
        return true;
      },
      "userRules:show": ({ workspace }) => {
        const ws =
          workspace?.trim() ||
          d.store.currentWorkspace?.path ||
          "";
        return userRulesShow(ws || undefined);
      },
      "userRules:open": ({ path: filePath }) => userRulesOpen(filePath),
      // 安全清单只从 daemon 取：硬拒清单是 `laji-security` 的编译期常量，客户端持有副本
      // 迟早会与实际判定不一致。旧 daemon 没有该 RPC → null，页面降级为纯提示。
      "security:catalog": async () => {
        const client = await d.daemon.ensureClient();
        const res = await client.getSecurityCatalog();
        if (!res) return null;
        return {
          protectedGroups: res.protected_groups.map((g) => ({
            id: g.id,
            label: g.label,
            entries: [...g.entries],
          })),
          hardDeny: [...res.hard_deny],
        };
      },
      // 自定义放行/拒绝目前写在 config.toml，页面上只提供「打开它」这一步。
      "security:openConfig": async () => {
        const err = await shell.openPath(daemonConfigPath());
        return err === "";
      },
      "desktop:permissionsStatus": () => getDesktopPermissionsStatus(),
      "desktop:permissionsDrag": () => {
        // `startDrag` 要求在手势里同步触发：这里不 await 任何东西。
        const started = startPermissionDrag(webContents.getFocusedWebContents());
        return { started, target: permissionDragTarget() };
      },
      "desktop:permissionsRequest": async ({ kind }) => {
        const normalized = kind === "screen" ? "screen" : "accessibility";
        return requestDesktopPermission(normalized);
      },
      "desktop:permissionsRelaunch": () => relaunchForDesktopPermissions(),
      "desktop:cuApprovalsList": () => listCuApprovals(),
      "desktop:cuApprovalsRemove": ({ key }) => removeCuApproval(String(key ?? "")),
      "desktop:cuApprovalsSet": ({ key, decision }) =>
        setCuApproval(String(key ?? ""), decision === "denied" ? "denied" : "always"),
      "desktop:cuApprovalsClear": () => clearCuApprovals(),
      "desktop:cuModelsLoad": () => {
        const filePath = path.join(path.dirname(daemonConfigPath()), "cu-models.json");
        try {
          const raw = fs.readFileSync(filePath, "utf8");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const models = Array.isArray(parsed.models)
            ? parsed.models
                .filter((m): m is Record<string, unknown> => m !== null && typeof m === "object")
                .map((m) => ({
                  id: String(m.id ?? "").trim(),
                  name: String(m.name ?? "").trim(),
                  provider: String(m.provider ?? "openai_compatible").trim() || "openai_compatible",
                  model_id: String(m.model_id ?? "").trim(),
                  base_url: String(m.base_url ?? "").trim(),
                  api_key: String(m.api_key ?? ""),
                  supports_vision: m.supports_vision !== false,
                }))
                .filter((m) => m.id !== "" && m.model_id !== "")
            : [];
          return {
            version: 1 as const,
            path: filePath,
            planner: typeof parsed.planner === "string" ? parsed.planner.trim() : "",
            decide: typeof parsed.decide === "string" ? parsed.decide.trim() : "",
            ground: typeof parsed.ground === "string" ? parsed.ground.trim() : "",
            models,
          };
        } catch {
          return { version: 1 as const, path: filePath, planner: "", decide: "", ground: "", models: [] };
        }
      },
      "desktop:cuModelsSave": ({ planner, decide, ground, models }) => {
        const filePath = path.join(path.dirname(daemonConfigPath()), "cu-models.json");
        const cleanModels = Array.isArray(models)
          ? models
              .filter((m) => m !== null && typeof m === "object")
              .map((m) => ({
                id: String(m.id ?? "").trim(),
                name: String(m.name ?? "").trim(),
                provider: String(m.provider ?? "openai_compatible").trim() || "openai_compatible",
                model_id: String(m.model_id ?? "").trim(),
                base_url: String(m.base_url ?? "").trim(),
                api_key: String(m.api_key ?? ""),
                supports_vision: m.supports_vision !== false,
              }))
              .filter((m) => m.id !== "" && m.model_id !== "")
          : [];
        const doc = {
          version: 1 as const,
          planner: String(planner ?? "").trim(),
          decide: String(decide ?? "").trim(),
          ground: String(ground ?? "").trim(),
          models: cleanModels,
        };
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, filePath);
        return { ...doc, path: filePath };
      },
      "security:relax": async ({ minutes }) => {
        const client = await d.daemon.ensureClient();
        const res = await client.setSecurityRelax(minutes);
        return res.seconds_left;
      },
      // 生效配置：值直接来自 daemon 读的那份 config.toml（不是应用侧 settings 的副本），
      // 所以设置页显示与 daemon 行为不会分叉。旧 daemon → null，页面降级为只读。
      "config:get": async () => {
        const client = await d.daemon.ensureClient();
        const res = await client.getConfig();
        if (!res) return null;
        return {
          configPath: res.config_path,
          entries: res.entries.map((e) => ({
            key: e.key,
            value: e.value,
            kind: e.kind,
            unit: e.unit,
            min: e.min,
            max: e.max,
            readonly: e.readonly,
          })),
        };
      },
      // 写回 config.toml + 热重载，返回**重载后回读**的生效值 —— 界面不要乐观更新，
      // 否则又回到「UI 显示 ≠ daemon 生效」。
      "config:update": async ({ values }) => {
        const client = await d.daemon.ensureClient();
        const res = await client.updateConfig(values);
        return {
          entries: res.entries.map((e) => ({
            key: e.key,
            value: e.value,
            kind: e.kind,
            unit: e.unit,
            min: e.min,
            max: e.max,
            readonly: e.readonly,
          })),
          error: res.error,
        };
      },
      "inspector:modelInteractions": ({ sessionRootRunId, runId }) =>
        readModelInteractions(sessionRootRunId, runId),
      "inspector:memoryOps": ({ sessionRootRunId, runId }) =>
        readMemoryOps(sessionRootRunId, runId),
      "dev:reload": ({ hard }) => {
        if (!developerFeaturesEnabled(d.appRoot)) throw new Error("developer tools are unavailable in packaged builds");
        const win = d.window();
        if (!win) throw new Error("no window");
        if (hard) win.webContents.reloadIgnoringCache();
        else win.webContents.reload();
        return null;
      },
      "dev:toggleDevTools": () => {
        if (!developerFeaturesEnabled(d.appRoot)) throw new Error("developer tools are unavailable in packaged builds");
        const win = d.window();
        if (!win) throw new Error("no window");
        win.webContents.toggleDevTools();
        return null;
      },
      "app:relaunch": () => {
        // `relaunch` 先把新进程排进队列，再让 quit 跑完正常退出链（daemon 要收尾）。
        app.relaunch();
        app.quit();
        return null;
      },
      "dev:openLogs": () => {
        if (!developerFeaturesEnabled(d.appRoot)) throw new Error("developer tools are unavailable in packaged builds");
        void shell.openPath(path.join(d.appInfo().userDataDir, "logs"));
        return null;
      },
      "snip:start": async () => {
        await d.startSnip();
        return null;
      },
      "find:start": ({ query, forward, findNext }) => {
        this.startFind(query, forward ?? true, findNext ?? false);
        return null;
      },
      "find:stop": () => {
        d.window()?.webContents.stopFindInPage("clearSelection");
        return null;
      },
    };
  }

  /**
   * Chromium 原生页面内查找：高亮由渲染引擎画，计数经 `found-in-page` 推回
   * （findResult 事件）。监听器每个 webContents 只挂一次。
   */
  private startFind(query: string, forward: boolean, findNext: boolean): void {
    const win = this.deps.window();
    if (!win) return;
    const wc = win.webContents;
    if (query === "") {
      wc.stopFindInPage("clearSelection");
      this.pushDesktop({ type: "findResult", matches: 0, active: 0 });
      return;
    }
    if (!this.findListenerAttached.has(wc.id)) {
      wc.on("found-in-page", (_event, result) => {
        this.pushDesktop({ type: "findResult", matches: result.matches, active: result.activeMatchOrdinal });
      });
      this.findListenerAttached.add(wc.id);
    }
    wc.findInPage(query, { forward, findNext });
  }

  /** `ListMcpServers` with the `ListTools.mcp_servers` fallback for daemons predating MCP v2. */
  private async mcpListInternal(): Promise<McpListView> {
    const configPath = this.deps.mcpConfig.file;
    let client: DaemonClient;
    try {
      client = await this.deps.daemon.ensureClient();
    } catch (e) {
      if (isDaemonTransportFailure(e)) {
        void this.deps.daemon.recoverConnection();
        return { source: "listMcpServers", servers: [], configPath };
      }
      throw e;
    }
    try {
      const res = await client.listMcpServers();
      return { source: "listMcpServers", servers: res.servers ?? [], configPath };
    } catch (e) {
      if (isDaemonTransportFailure(e)) {
        void this.deps.daemon.recoverConnection();
        return { source: "listMcpServers", servers: [], configPath };
      }
      if (!(isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED)) throw e;
      const tools = await client.listTools();
      return { source: "listTools", servers: tools.mcp_servers ?? [], configPath };
    }
  }

  /** Daemon `GetUsage` rows mapped to the page's row shape; the local ledger when the RPC is missing or fails. */
  private async usageReport(query: InvokeParams<"usage:report">["query"]): Promise<UsageReport> {
    const filter = { workspaceRoot: query.workspaceRoot, sinceMs: query.sinceMs, untilMs: query.untilMs };
    let reason: string;
    try {
      const client = await this.deps.daemon.ensureClient();
      const res = await client.getUsage({
        workspace_root: query.workspaceRoot,
        since_ms: query.sinceMs,
        until_ms: query.untilMs,
        group_by: query.groupBy === "day" ? "USAGE_GROUP_BY_DAY" : "USAGE_GROUP_BY_MODEL",
      });
      const rows = (res.rows ?? []).map((r) => toUsageRow(r, query.groupBy));
      const totals = res.totals ? toUsageRow(res.totals, query.groupBy) : emptyRow("");
      return { source: "daemon", groupBy: query.groupBy, rows, totals: { ...totals, key: "" }, fallbackReason: null };
    } catch (e) {
      reason = isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED ? "unimplemented" : describeError(e);
      this.deps.log.info(`GetUsage unavailable (${reason}); serving the local ledger (${this.deps.usage.size} entries)`);
    }
    return { ...this.deps.usage.report(query.groupBy, filter), fallbackReason: reason };
  }

  private async indexView(call: (c: DaemonClient) => Promise<IndexStatusResponseProto | null>): Promise<IndexView> {
    try {
      const client = await this.deps.daemon.ensureClient();
      const status = await call(client);
      if (!status) return { kind: "error", detail: "daemon returned no status" };
      return { kind: "status", status };
    } catch (e) {
      if (isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED) return { kind: "unsupported" };
      return { kind: "error", detail: describeError(e) };
    }
  }
}

function toUsageRow(r: UsageRowProto, groupBy: "day" | "model"): UsageRowView {
  const model = r.provider || r.model_id ? `${r.provider}/${r.model_id}` : r.key;
  return {
    key: r.key ?? "",
    model: groupBy === "model" ? model : (r.profile ?? ""),
    inputTokens: Number(r.input_tokens) || 0,
    outputTokens: Number(r.output_tokens) || 0,
    cacheReadTokens: Number(r.cache_read_tokens) || 0,
    costUsdMicros: Number(r.cost_usd_micros) || 0,
    calls: Number(r.calls) || 0,
    runs: Number(r.runs) || 0,
    firstTsMs: Number(r.first_ts_ms) || 0,
    lastTsMs: Number(r.last_ts_ms) || 0,
  };
}

function insideOrThrow(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  const relative = path.relative(root, abs);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`path escapes the workspace: ${rel}`);
  return abs;
}

/** `shell.showItemInFolder` 和 URL 处理器对不存在的路径是静默空操作——点击就等于「没反应」，先给出原因。 */
function requireOnDisk(abs: string): string {
  if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  return abs;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v).slice(0, 200);
  } catch {
    return String(v);
  }
}
