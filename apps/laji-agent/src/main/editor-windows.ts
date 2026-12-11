// In-process Editor windows (Explorer + Monaco + terminal). One BrowserWindow per
// workspace path; Agent stays in the primary window — same pattern as Cursor.

import { dialog, nativeTheme, shell } from "electron";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { openPathInBrowser } from "./open-in-browser";
import { openSnippet } from "./snippet-open";

import { describeError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { ConnectionState, EditorContext } from "@laji/client-core/shared/model";
import type { HostToWebview } from "@laji/client-core/shared/messages";

import type {
  DesktopEvent,
  DesktopInvokeMap,
  InvokeMethod,
  InvokeParams,
  InvokeResponse,
  InvokeResult,
  McpListView,
  SavedPasteItem,
  WorkspaceState,
} from "../shared/desktop-messages";
import { IPC_CHANNELS, decodeInvokeRequest } from "../shared/desktop-messages";
import {
  agentVisibleWorkspaces,
  migrateTaskToolSelection,
  patchTaskToolSelection,
  workspaceToolDefaults,
} from "../shared/state";
import { PET_SPACE_DIR_NAME } from "../shared/user-data-layout";
import { normalizeSettings, resolveTheme } from "../shared/settings";
import type { RunListEntry } from "../shared/run-list";
import type { WorkspaceFiles } from "./files";
import { readClipboardImage } from "./clipboard-image";
import { gitStatusSummary } from "./git-diff";
import type { StateStore } from "./state-store";
import type { TerminalManager } from "./terminal";
import { applyTitleBarOverlay, createEditorWindow } from "./window";

const FILE_SEARCH_MAX = 200;

type Handlers = { [M in InvokeMethod]: (params: InvokeParams<M>) => Promise<InvokeResult<M>> | InvokeResult<M> };

function insideOrThrow(root: string, rel: string): string {
  const abs = fs.realpathSync(root);
  const normalized = path.normalize(path.join(abs, rel));
  if (!normalized.startsWith(abs)) throw new Error("path outside workspace");
  return normalized;
}

function workspaceKey(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

interface EditorEntry {
  win: BrowserWindow;
  /** Original workspace path (preserves casing for IPC / UI). */
  workspacePath: string;
  /** File to open once the renderer finishes its first load. */
  pendingFile: { relPath: string; line?: number } | null;
}

export interface EditorWindowDeps {
  distDir: string;
  devServerUrl: string | null;
  iconPath: string | null;
  store: StateStore;
  files: WorkspaceFiles;
  terminals: TerminalManager;
  appInfo: () => DesktopInvokeMap["app:info"]["result"];
  agentWindow: () => BrowserWindow | null;
  /** Switch Agent to `workspace` and push workspace state to the Agent renderer. */
  focusAgent: (workspace: string) => void;
  /** Mirror workspace/settings changes to the Agent window. */
  syncAgentDesktop: (ev: DesktopEvent) => void;
  /** Align daemon session with the workspace being opened (best effort). */
  syncSessionWorkspace: (path: string) => void;
  listRuns: () => Promise<RunListEntry[]>;
  openRun: (runId: string, workspaceRoot: string) => Promise<null>;
  dismissRun: (workspaceRoot: string, sessionRootRunId: string) => Promise<{ dismissedTaskKeys: string[]; deletedRunIds: string[] }>;
  daemonConnection: () => ConnectionState;
  daemonReconnect: () => Promise<ConnectionState>;
  /** Push the current session frame without a renderer `ready` handshake. */
  sessionInit: () => HostToWebview;
  setEditorContext: (editor: EditorContext) => void;
  skillsList: () => InvokeResult<"skills:list">;
  mcpList: () => Promise<McpListView>;
  completeRequest: (params: InvokeParams<"complete:request">) => Promise<InvokeResult<"complete:request">>;
  onSettingsChanged: () => void;
  /** Embedded Editor windows opened or closed — sync Agent sidebar pill state. */
  onEditorWindowsChanged?: () => void;
  log: Logger;
}

export class EditorWindowManager {
  private readonly handlers: Handlers;
  private readonly entries = new Map<string, EditorEntry>();
  private readonly wcIds = new Set<number>();
  /** Set for the duration of `onInvoke` so handlers can target the caller window. */
  private invokeSender: WebContents | null = null;

  constructor(private readonly deps: EditorWindowDeps) {
    this.handlers = this.buildHandlers();
  }

  isTrusted(sender: WebContents): boolean {
    return this.wcIds.has(sender.id);
  }

  broadcast(ev: DesktopEvent): void {
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) this.pushTo(entry.win, ev);
    }
  }

  broadcastSession(msg: HostToWebview): void {
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) {
        entry.win.webContents.send(IPC_CHANNELS.sessionEvent, msg);
      }
    }
  }

  /**
   * 只发给一个编辑器窗口（按 webContents id）。
   *
   * 读者私有的消息（如 `historyDeferred`：每个窗口的「我还没读过哪些轮次」不同）必须定向投递；
   * 广播同一份 runIds 会让后到的窗口覆盖先到的，两个窗口互相把对方未读的轮次标成已读。
   */
  sendToWebContents(webContentsId: number, msg: HostToWebview): void {
    for (const entry of this.entries.values()) {
      if (entry.win.isDestroyed()) continue;
      if (entry.win.webContents.id !== webContentsId) continue;
      entry.win.webContents.send(IPC_CHANNELS.sessionEvent, msg);
      return;
    }
  }

  broadcastWorkspace(): void {
    this.broadcast({ type: "workspace", state: this.workspaceState() });
  }

  /** Re-apply native title bar colours after theme preference changes. */
  refreshTitleBarTheme(): void {
    const theme = resolveTheme(this.deps.store.settings.theme, nativeTheme.shouldUseDarkColors);
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) applyTitleBarOverlay(entry.win, theme);
    }
  }

  /** Paths with a live embedded Editor BrowserWindow. */
  listOpenWorkspaces(): string[] {
    const out: string[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) out.push(entry.workspacePath);
    }
    return out;
  }

  isWorkspaceOpen(workspacePath: string): boolean {
    const key = workspaceKey(workspacePath);
    const entry = this.entries.get(key);
    return entry !== undefined && !entry.win.isDestroyed();
  }

  private notifyWindowsChanged(): void {
    this.deps.onEditorWindowsChanged?.();
  }

  async open(workspacePath: string): Promise<void> {
    if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
      throw new Error(`not a directory: ${workspacePath}`);
    }
    const key = workspaceKey(workspacePath);
    const existing = this.entries.get(key);
    if (existing?.win.isDestroyed()) {
      this.entries.delete(key);
    } else if (existing) {
      this.focusWindow(existing.win);
      this.pushSessionInit(existing.win);
      this.notifyWindowsChanged();
      return;
    }

    this.deps.syncSessionWorkspace(workspacePath);
    this.deps.store.openWorkspace(workspacePath);
    const theme = resolveTheme(this.deps.store.settings.theme, nativeTheme.shouldUseDarkColors);
    const win = createEditorWindow({
      distDir: this.deps.distDir,
      devServerUrl: this.deps.devServerUrl,
      iconPath: this.deps.iconPath,
      theme,
      log: this.deps.log,
      anchor: this.deps.agentWindow(),
    });

    const entry: EditorEntry = { win, workspacePath, pendingFile: null };
    this.entries.set(key, entry);
    this.wcIds.add(win.webContents.id);

    win.on("closed", () => {
      this.entries.delete(key);
      this.wcIds.delete(win.webContents.id);
      this.notifyWindowsChanged();
    });
    this.notifyWindowsChanged();

    const bootstrap = () => {
      this.pushTo(win, { type: "workspace", state: this.workspaceState() });
      this.pushTo(win, { type: "settings", settings: this.deps.store.settings });
      this.pushTo(win, { type: "systemTheme", dark: nativeTheme.shouldUseDarkColors });
      this.pushSessionInit(win);
      if (entry.pendingFile) {
        const pending = entry.pendingFile;
        entry.pendingFile = null;
        this.pushTo(win, { type: "openFile", path: pending.relPath, line: pending.line });
      }
    };

    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", bootstrap);
    } else {
      bootstrap();
    }

    this.deps.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
  }

  async openFile(workspacePath: string, relPath: string, line?: number): Promise<void> {
    const key = workspaceKey(workspacePath);
    await this.open(workspacePath);
    const entry = this.entries.get(key);
    if (!entry || entry.win.isDestroyed()) return;
    if (entry.win.webContents.isLoading()) {
      entry.pendingFile = { relPath, line };
      return;
    }
    this.pushTo(entry.win, { type: "openFile", path: relPath, line });
  }

  async onInvoke(event: IpcMainInvokeEvent, raw: unknown): Promise<InvokeResponse<unknown>> {
    if (!this.isTrusted(event.sender)) return { ok: false, error: "untrusted sender" };
    const req = decodeInvokeRequest(raw);
    if (!req) return { ok: false, error: "malformed request" };
    this.invokeSender = event.sender;
    try {
      const handler = this.handlers[req.method] as (p: unknown) => Promise<unknown> | unknown;
      if (!handler) return { ok: false, error: `unsupported method: ${req.method}` };
      const result = await handler(req.params);
      return { ok: true, result: result ?? null };
    } catch (e) {
      const text = describeError(e);
      this.deps.log.error(`${req.method}: ${text}`);
      return { ok: false, error: text };
    } finally {
      this.invokeSender = null;
    }
  }

  private focusWindow(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  private windowFor(sender: WebContents): BrowserWindow | null {
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed() && entry.win.webContents.id === sender.id) return entry.win;
    }
    return null;
  }

  private callerWindow(): BrowserWindow | null {
    return this.invokeSender ? this.windowFor(this.invokeSender) : null;
  }

  private pushTo(win: BrowserWindow, ev: DesktopEvent): void {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC_CHANNELS.desktopEvent, ev);
  }

  private pushSessionTo(win: BrowserWindow, msg: HostToWebview): void {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC_CHANNELS.sessionEvent, msg);
  }

  /** Editor Chat subscribes via `onHostMessage`; init + connection must arrive without `ready`. */
  private pushSessionInit(win: BrowserWindow): void {
    this.pushSessionTo(win, this.deps.sessionInit());
    this.pushSessionTo(win, { type: "connection", connection: this.deps.daemonConnection() });
  }

  private pushToCaller(ev: DesktopEvent): void {
    const win = this.callerWindow();
    if (win) this.pushTo(win, ev);
  }

  private workspaceState(): WorkspaceState {
    const current = this.deps.store.currentWorkspace;
    // 同 ipc.ts：桌宠 `Pet` 空间不进 Agent 视图，当前停留的那一格除外。
    const recent = agentVisibleWorkspaces(
      this.deps.store.recentWorkspaces,
      path.join(this.deps.appInfo().userDataDir, PET_SPACE_DIR_NAME),
      current?.path ?? null,
    );
    const toolDefaultsByPath: Record<string, { skills: string[]; connectors: string[]; experts: string[] }> = {};
    const taskTitlesByPath: Record<string, Record<string, string>> = {};
    const pinnedTaskIdsByPath: Record<string, string[]> = {};
    const archivedTaskIdsByPath: Record<string, string[]> = {};
    for (const w of recent) {
      const sess = this.deps.store.session(w.path);
      toolDefaultsByPath[w.path] = workspaceToolDefaults(sess);
      if (sess?.taskTitles && Object.keys(sess.taskTitles).length > 0) {
        taskTitlesByPath[w.path] = { ...sess.taskTitles };
      }
      if (sess?.pinnedTaskIds && sess.pinnedTaskIds.length > 0) {
        pinnedTaskIdsByPath[w.path] = [...sess.pinnedTaskIds];
      }
      if (sess?.archivedTaskIds && sess.archivedTaskIds.length > 0) {
        archivedTaskIdsByPath[w.path] = [...sess.archivedTaskIds];
      }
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

  private agentWorkspaceState(): WorkspaceState {
    return this.workspaceState();
  }

  private openWorkspaceFromEditor(p: string): WorkspaceState {
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`not a directory: ${p}`);
    this.deps.store.openWorkspace(p);
    const state = this.workspaceState();
    this.pushToCaller({ type: "workspace", state });
    this.deps.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
    return state;
  }

  private buildHandlers(): Handlers {
    const d = this.deps;
    const unsupported = () => {
      throw new Error("not available in Laji Editor");
    };
    const base: Partial<Handlers> = {
      "app:info": () => d.appInfo(),
      "workspace:state": () => this.workspaceState(),
      "workspace:pick": async () => {
        const win = this.callerWindow();
        const options = { properties: ["openDirectory" as const, "createDirectory" as const], title: "Select workspace" };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "workspace:open": ({ path: p }) => this.openWorkspaceFromEditor(p),
      "workspace:remove": ({ path: p }) => {
        d.store.removeWorkspace(p);
        const state = this.workspaceState();
        this.pushToCaller({ type: "workspace", state });
        d.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
        return state;
      },
      "workspace:reorder": ({ paths }) => {
        d.store.reorderWorkspaces(paths);
        const state = this.workspaceState();
        this.pushToCaller({ type: "workspace", state });
        d.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
        return state;
      },
      "workspace:revealInFolder": ({ path: p }) => {
        // Absolute space roots may sit outside the workspace open in this window; see ipc.ts.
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
        this.pushToCaller({ type: "workspace", state });
        d.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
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
        const state = this.workspaceState();
        this.pushToCaller({ type: "workspace", state });
        d.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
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
        this.pushToCaller({ type: "workspace", state });
        d.syncAgentDesktop({ type: "workspace", state: this.agentWorkspaceState() });
        return state;
      },
      "files:search": async ({ query, limit }) => {
        const root = this.requireWorkspace();
        return d.files.search(root, query, Math.min(FILE_SEARCH_MAX, Math.max(1, Math.floor(limit))));
      },
      "files:tree": ({ dir }) => d.files.tree(this.requireWorkspace(), dir),
      "files:read": ({ path: p }) => d.files.read(this.requireWorkspace(), p),
      "files:write": ({ path: p, content }) => d.files.write(this.requireWorkspace(), p, content),
      "files:readBlob": ({ path: p }) => d.files.readBlob(this.requireWorkspace(), p),
      "files:savePaste": ({ items }) => d.files.savePaste(this.requireWorkspace(), items),
      "files:saveClipboardImage": async (): Promise<SavedPasteItem> => {
        // 读不到就报错，不能静默返回 null：渲染层只能看到「没文件」，不知道断在哪。
        const image = await readClipboardImage();
        if (image === null) throw new Error("clipboard has no readable image data");
        const saved = await d.files.saveClipboardImage(this.requireWorkspace(), image.bytes, {
          name: image.fileName,
          mimeType: image.mimeType,
        });
        if (saved === null) throw new Error("clipboard image is empty or bigger than the attachment limit");
        return saved;
      },
      "files:openExternal": async ({ path: p }) => {
        const err = await shell.openPath(insideOrThrow(this.requireWorkspace(), p));
        if (err !== "") throw new Error(err);
        return true;
      },
      "files:openInBrowser": async ({ path: p }) => {
        await openPathInBrowser(insideOrThrow(this.requireWorkspace(), p));
        return true;
      },
      "files:resolvePath": ({ path: p }) => insideOrThrow(this.requireWorkspace(), p),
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
        // See ipc.ts: paths outside this workspace prove nothing, so report "cannot tell".
        return escaped > 0 ? null : existing;
      },
      "files:revealInFolder": ({ path: p }) => {
        // 引用目录是工作区外的绝对路径：定位文件管理器不会吐内容，也没写权限，直通。
        shell.showItemInFolder(path.isAbsolute(p) ? p : insideOrThrow(this.requireWorkspace(), p));
        return true;
      },
      "files:openSnippet": ({ text, ext, mode }) => openSnippet(text, ext, mode),
      "git:status": async () => gitStatusSummary(this.requireWorkspace()),
      "complete:request": (params) => d.completeRequest(params),
      "runs:list": () => d.listRuns(),
      "runs:open": ({ runId, workspaceRoot }) => d.openRun(runId, workspaceRoot),
      "runs:dismiss": ({ workspaceRoot, sessionRootRunId }) => d.dismissRun(workspaceRoot, sessionRootRunId),
      "editor:context": ({ editor }) => {
        d.setEditorContext(editor);
        return null;
      },
      "skills:list": () => d.skillsList(),
      "mcp:list": () => d.mcpList(),
      "daemon:connection": () => d.daemonConnection(),
      "daemon:reconnect": () => d.daemonReconnect(),
      "settings:get": () => d.store.settings,
      "settings:set": ({ settings }) => {
        const normalized = normalizeSettings({ ...d.store.settings, ...settings });
        d.store.setSettings(normalized);
        d.store.flush();
        this.pushToCaller({ type: "settings", settings: normalized });
        d.syncAgentDesktop({ type: "settings", settings: normalized });
        d.onSettingsChanged();
        this.refreshTitleBarTheme();
        return normalized;
      },
      /** Renderer-reported theme for this editor window (keeps its title-bar overlay in step). */
      "desktop:chromeTheme": ({ theme, dimmed }: InvokeParams<"desktop:chromeTheme">) => {
        const win = this.callerWindow();
        if (win) applyTitleBarOverlay(win, theme === "dark" ? "dark" : "light", dimmed === true);
        return null;
      },
      "terminal:profiles": () => d.terminals.profiles(),
      "terminal:create": ({ cols, rows, profileId }) => {
        const root = this.requireWorkspace();
        return d.terminals.create(root, cols, rows, profileId);
      },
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
      "shell:openExternal": async ({ url }) => {
        await shell.openExternal(url);
        return true;
      },
      "agent:focus": async ({ workspace }) => {
        d.focusAgent(workspace);
        return null;
      },
    } satisfies Partial<Handlers>;

    return new Proxy(base as Handlers, {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        return () => unsupported();
      },
    });
  }

  private requireWorkspace(): string {
    const root = this.deps.store.currentWorkspace?.path;
    if (!root) throw new Error("no workspace selected");
    return root;
  }
}
