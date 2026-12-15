// IPC surface of the main process. Every request is validated
// (`decodeInvokeRequest`) and must come from the main frame of our own window;
// handlers are a typed table so adding a method to `DesktopInvokeMap` without an
// implementation is a compile error.

import { dialog, ipcMain, shell } from "electron";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import type { DaemonClient } from "@laji/client-core/daemon/client";
import { GrpcCode, describeError, isGrpcError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { decodeWebviewMessage } from "@laji/client-core/shared/messages";
import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { IndexStatusResponseProto, UsageRowProto } from "@laji/client-core/shared/protocol";

import type { DesktopEvent, DesktopInvokeMap, IndexView, InvokeMethod, InvokeParams, InvokeResponse, InvokeResult, McpListView, WorkspaceState } from "../shared/desktop-messages";
import { IPC_CHANNELS, decodeInvokeRequest } from "../shared/desktop-messages";
import {
  filterDismissedTasks,
  mergeRunListEntries,
  missingSessionRootIds,
  sessionTaskKey,
  toRunListEntry,
} from "../shared/run-list";
import type { RunListEntry } from "../shared/run-list";
import { normalizeSettings } from "../shared/settings";
import {
  migrateTaskToolSelection,
  patchTaskToolSelection,
  removeTaskToolSelection,
  workspaceName,
  WORKBENCH_DIR_NAME,
  workspaceToolDefaults,
} from "../shared/state";
import { buildWorkbenchDemoRunList } from "../shared/workbench-demo";
import { isWorkbenchDemoEnabled } from "./workbench-demo-seed";
import type { UsageReport, UsageRowView } from "../shared/usage";
import { emptyRow } from "../shared/usage";
import type { DesktopDaemon } from "./daemon";
import type { WorkspaceFiles } from "./files";
import type { McpConfigFile } from "./mcp-config-file";
import type { ModelConfigFile } from "./model-config-file";
import { McpCustomStore } from "./mcp-custom-store";
import type { SkillsStore } from "./skills-store";
import type { PluginStore } from "./plugin-store";
import type { ExpertsStore } from "./experts-store";
import { probeModelProvider } from "./model-probe";
import type { SecretStore } from "./secrets";
import { resolveDaemonApiKey } from "./secrets";
import type { DesktopSessionController, SessionSettings } from "./session";
import type { StateStore } from "./state-store";
import type { TerminalManager } from "./terminal";
import type { UpdaterService } from "./updater";
import type { UsageStore } from "./usage-store";

/** Cap for the `@` picker results; the popover shows a scrollable subset anyway. */
const FILE_SEARCH_MAX = 200;

/** Max GetRun lookups per sidebar refresh when ListRuns dropped session roots. */
const SIDEBAR_ROOT_HYDRATE_MAX = 24;

async function listRunsForSidebar(client: DaemonClient, limit: number, dismissed: ReadonlySet<string>): Promise<RunListEntry[]> {
  // `by_session`：`limit` 计「每个工作区」的会话数——侧栏一行就是一个会话，按 run 条数
  // 分页会让多轮会话把窗口吃光；窗口按工作区独立，活跃工作区不会顶掉其它工作区的会话。
  const raw = await client.listRuns(limit, false, true);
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

export interface IpcDeps {
  window: () => BrowserWindow | null;
  daemon: DesktopDaemon;
  controller: DesktopSessionController;
  store: StateStore;
  secrets: SecretStore;
  files: WorkspaceFiles;
  terminals: TerminalManager;
  updater: UpdaterService;
  usage: UsageStore;
  mcpConfig: McpConfigFile;
  modelConfig: ModelConfigFile;
  /** Sync managed model block (includes api_key from secrets / dev file). */
  syncModelProfiles: () => boolean;
  mcpCustom: McpCustomStore;
  skills: SkillsStore;
  plugins: PluginStore;
  experts: ExpertsStore;
  sessionSettings: () => SessionSettings;
  appInfo: () => DesktopInvokeMap["app:info"]["result"];
  /** Settings were saved: apply side effects outside the store (tray, session, daemon). */
  onSettingsChanged: () => void;
  log: Logger;
}

type Handlers = { [M in InvokeMethod]: (params: InvokeParams<M>) => Promise<InvokeResult<M>> | InvokeResult<M> };

export class IpcHub {
  private readonly handlers: Handlers;

  constructor(private readonly deps: IpcDeps) {
    this.handlers = this.buildHandlers();
  }

  install(): void {
    ipcMain.handle(IPC_CHANNELS.invoke, (event, raw: unknown) => this.onInvoke(event, raw));
    ipcMain.on(IPC_CHANNELS.sessionPost, (event, raw: unknown) => this.onSessionPost(event, raw));
  }

  /** Push a session protocol message to the renderer. */
  postSession(msg: HostToWebview): void {
    this.deps.window()?.webContents.send(IPC_CHANNELS.sessionEvent, msg);
  }

  pushDesktop(ev: DesktopEvent): void {
    this.deps.window()?.webContents.send(IPC_CHANNELS.desktopEvent, ev);
  }

  workspaceState(): WorkspaceState {
    const current = this.deps.store.currentWorkspace;
    const recent = this.deps.store.recentWorkspaces;
    const toolDefaultsByPath: Record<string, { skills: string[]; connectors: string[] }> = {};
    for (const w of recent) {
      toolDefaultsByPath[w.path] = workspaceToolDefaults(this.deps.store.session(w.path));
    }
    return {
      current,
      recent,
      session: current ? this.deps.store.session(current.path) : null,
      toolDefaultsByPath,
    };
  }

  /** 新装技能装进工作区的 defaultSkills（手动取消勾选是唯一的关闭方式）。
   *  mode=migrate 是改名场景：只把旧名的勾选迁到新名，不扩散到没勾过的工作区。
   *  only 是安装弹窗显式勾选的工作区路径列表：给了就只绑这些，不给则按 mode 处理全部。 */
  private bindSkillToWorkspaces(name: string, mode: "add" | "migrate", replace?: string, only?: readonly string[]): void {
    const targets = only ? this.deps.store.recentWorkspaces.filter((w) => only.includes(w.path)) : this.deps.store.recentWorkspaces;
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
   * Switch the session and persisted state to `p`; false when a run is active
   * (nothing changes then). Re-opening the current workspace only bumps `lastOpenedMs`.
   */
  openWorkspace(p: string): boolean {
    if (this.deps.store.currentWorkspace?.path !== p) {
      if (!this.deps.controller.setWorkspace(p, workspaceName(p))) return false;
    }
    this.deps.store.openWorkspace(p);
    this.pushDesktop({ type: "workspace", state: this.workspaceState() });
    return true;
  }

  private trusted(sender: WebContents): boolean {
    const win = this.deps.window();
    return win !== null && !win.isDestroyed() && sender.id === win.webContents.id;
  }

  private async onInvoke(event: IpcMainInvokeEvent, raw: unknown): Promise<InvokeResponse<unknown>> {
    if (!this.trusted(event.sender)) {
      this.deps.log.warn(`ipc request from an unexpected sender (${event.sender.id}) rejected`);
      return { ok: false, error: "untrusted sender" };
    }
    const req = decodeInvokeRequest(raw);
    if (!req) {
      this.deps.log.warn(`malformed ipc request rejected: ${safeJson(raw)}`);
      return { ok: false, error: "malformed request" };
    }
    try {
      const handler = this.handlers[req.method] as (p: unknown) => Promise<unknown> | unknown;
      const result = await handler(req.params);
      return { ok: true, result: result ?? null };
    } catch (e) {
      const text = describeError(e);
      const missingFile = isEnoent(e) && (req.method === "files:read" || req.method === "files:readBlob");
      if (missingFile) {
        this.deps.log.warn(`${req.method}: ${text}`);
      } else {
        this.deps.log.error(`${req.method}: ${text}`);
      }
      return { ok: false, error: text };
    }
  }

  private onSessionPost(event: IpcMainEvent, raw: unknown): void {
    if (!this.trusted(event.sender)) return;
    const msg = decodeWebviewMessage(raw);
    if (!msg) {
      this.deps.log.warn(`dropping malformed session message: ${safeJson(raw)}`);
      return;
    }
    void this.deps.controller.handle(msg).catch((e: unknown) => {
      this.deps.log.error(`handling ${msg.type} failed: ${describeError(e)}`);
    });
  }

  private requireWorkspace(): string {
    const root = this.deps.store.currentWorkspace?.path;
    if (!root) throw new Error("no workspace selected");
    return root;
  }

  private buildHandlers(): Handlers {
    const d = this.deps;
    return {
      "app:info": () => d.appInfo(),
      "workspace:state": () => this.workspaceState(),
      "workspace:pick": async () => {
        const win = d.window();
        const options = { properties: ["openDirectory" as const, "createDirectory" as const], title: "Select workspace" };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "workspace:open": ({ path: p }) => {
        if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`not a directory: ${p}`);
        if (!this.openWorkspace(p)) throw new Error("cancel the current run before switching workspaces");
        return this.workspaceState();
      },
      "workspace:remove": ({ path: p }) => {
        if (d.store.recentWorkspaces.find((r) => r.path === p)?.kind === "workbench") {
          throw new Error("the default workbench space cannot be removed");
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
      "workspace:setToolDefaults": ({ path: p, defaultSkills, defaultConnectors }) => {
        if (typeof p !== "string" || p.trim() === "") throw new Error("path required");
        const patch: Partial<import("../shared/state").WorkspaceSession> = {};
        if (defaultSkills !== undefined) {
          patch.defaultSkills = defaultSkills.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        if (defaultConnectors !== undefined) {
          patch.defaultConnectors = defaultConnectors.filter((n) => typeof n === "string" && n.trim() !== "");
        }
        d.store.setSession(p, patch);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "session:setToolSelection": ({ path: p, sessionRootRunId, skills, connectors }) => {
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
        const next = patchTaskToolSelection(current, sessionRootRunId, patch, wsDefaults);
        d.store.setSession(p, { taskToolDefaults: next.taskToolDefaults });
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
      "runs:list": async () => {
        const client = await d.daemon.ensureClient();
        const dismissed = new Set(d.store.dismissedTaskKeys);
        const merged = await listRunsForSidebar(client, d.store.settings.historyLimit, dismissed);
        const workbench = d.store.recentWorkspaces.find((w) => w.kind === "workbench");
        const workbenchPath = workbench?.path ?? path.join(d.appInfo().userDataDir, WORKBENCH_DIR_NAME);
        if (isWorkbenchDemoEnabled(workbenchPath)) {
          const demoIds = new Set(merged.filter((r) => r.workspaceRoot === workbenchPath).map((r) => r.runId));
          const demoRuns = buildWorkbenchDemoRunList(workbenchPath).filter((r) => !demoIds.has(r.runId));
          return [...demoRuns, ...merged].sort((a, b) => b.createdAtMs - a.createdAtMs);
        }
        return merged;
      },
      "runs:dismiss": async ({ workspaceRoot, sessionRootRunId }) => {
        if (typeof workspaceRoot !== "string" || workspaceRoot === "") throw new Error("workspaceRoot required");
        if (typeof sessionRootRunId !== "string" || sessionRootRunId === "") throw new Error("sessionRootRunId required");
        const deletedRunIds = await d.controller.purgeSidebarSession(workspaceRoot, sessionRootRunId);
        const key = sessionTaskKey({ workspaceRoot, runId: sessionRootRunId });
        d.store.dismissTask(key);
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
        }
        await d.controller.openRunFromSidebar(runId, workspaceRoot, workspaceName(workspaceRoot));
        return null;
      },
      "files:search": async ({ query, limit }) => {
        const root = this.requireWorkspace();
        return d.files.search(root, query, Math.min(FILE_SEARCH_MAX, Math.max(1, Math.floor(limit))));
      },
      "files:tree": ({ dir }) => d.files.tree(this.requireWorkspace(), dir),
      "files:read": ({ path: p }) => d.files.read(this.requireWorkspace(), p),
      "files:readBlob": ({ path: p }) => d.files.readBlob(this.requireWorkspace(), p),
      "files:write": ({ path: p, content }) => d.files.write(this.requireWorkspace(), p, content),
      "files:savePaste": ({ items }) => d.files.savePaste(this.requireWorkspace(), items),
      "files:openExternal": async ({ path: p }) => {
        const abs = insideOrThrow(this.requireWorkspace(), p);
        const err = await shell.openPath(abs);
        if (err !== "") throw new Error(err);
        return true;
      },
      "files:revealInFolder": ({ path: p }) => {
        shell.showItemInFolder(insideOrThrow(this.requireWorkspace(), p));
        return true;
      },
      "settings:get": () => d.store.settings,
      "settings:set": async ({ settings }) => {
        const normalized = normalizeSettings(settings);
        d.store.setSettings(normalized);
        d.syncModelProfiles();
        d.daemon.reconfigure();
        await d.daemon.restart();
        d.controller.updateSettings(d.sessionSettings());
        d.onSettingsChanged();
        this.pushDesktop({ type: "settings", settings: normalized });
        return normalized;
      },
      "secrets:status": () => d.secrets.status(),
      "secrets:modelKeyStatus": ({ modelIds }) => {
        const out: Record<string, boolean> = {};
        for (const id of modelIds) {
          out[id] = d.secrets.modelKeyPresent(id);
        }
        return out;
      },
      "secrets:setModelApiKey": async ({ modelId, apiKey }) => {
        d.secrets.setModelApiKey(modelId, apiKey.trim());
        d.log.info(apiKey.trim() === "" ? `model key removed (${modelId})` : `model key stored (${modelId})`);
        d.syncModelProfiles();
        await d.daemon.restart();
        return d.secrets.modelKeyPresent(modelId);
      },
      "secrets:setApiKey": async ({ apiKey }) => {
        const trimmed = apiKey.trim();
        d.secrets.setApiKey(trimmed);
        d.log.info(trimmed === "" ? "API key removed" : "API key stored (encrypted)");
        if (trimmed !== "") {
          await d.daemon.restart();
        }
        return d.secrets.status();
      },
      "daemon:connection": () => d.daemon.connection,
      "daemon:restart": async () => {
        await d.daemon.restart();
        return d.daemon.connection;
      },
      "daemon:reconnect": async () => {
        await d.daemon.reconnect();
        return d.daemon.connection;
      },
      "daemon:tools": async () => {
        const client = await d.daemon.ensureClient();
        const res = await client.listTools();
        return { tools: res.tools ?? [], mcpServers: res.mcp_servers ?? [] };
      },
      "daemon:indexStatus": async () => this.indexView((c) => c.indexStatus(this.requireWorkspace())),
      "daemon:rebuildIndex": async () => this.indexView(async (c) => (await c.rebuildIndex(this.requireWorkspace())).status),
      "terminal:create": ({ cols, rows }) => d.terminals.create(this.requireWorkspace(), cols, rows),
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
      "agent:focus": () => null,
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
      "updater:install": () => {
        d.updater.install();
        return null;
      },
      "shell:openExternal": async ({ url }) => {
        await shell.openExternal(url);
        return true;
      },
      "shell:openPath": async ({ path: p }) => {
        const err = await shell.openPath(p);
        if (err !== "") throw new Error(err);
        return true;
      },
      "model:probe": async ({ request }) => {
        const stored = resolveDaemonApiKey(d.secrets) ?? "";
        const apiKey = request.apiKey.trim() !== "" ? request.apiKey : stored;
        const result = await probeModelProvider({ ...request, apiKey });
        d.log.info(`model probe ${request.provider} ${result.endpoint}: ${result.ok ? `ok (${result.models.length} models, ${result.latencyMs} ms)` : `${result.reason} ${result.detail}`}`);
        return result;
      },
      "models:catalog": async () => {
        const client = await d.daemon.ensureClient();
        return client.listModelProfiles();
      },
      "usage:report": ({ query }) => this.usageReport(query),
      "mcp:list": () => this.mcpList(),
      "mcp:reload": async ({ name }) => {
        const client = await d.daemon.ensureClient();
        const res = await client.reloadMcpServer(name);
        d.log.info(`mcp ${name} reloaded: state=${String(res.server?.state ?? "?")} +${res.tools_added?.length ?? 0} -${res.tools_removed?.length ?? 0}`);
        return { server: res.server ?? null, tools_added: res.tools_added ?? [], tools_removed: res.tools_removed ?? [] };
      },
      "mcp:config": () => d.mcpConfig.read(),
      "mcp:addServer": ({ form }) => {
        const res = d.mcpConfig.addServer(form);
        d.log.info(`mcp server ${form.name} ${res.changed ? "replaced" : "added"} in ${res.path}${res.backupPath ? ` (backup ${res.backupPath})` : ""}`);
        return res;
      },
      "mcp:removeServer": ({ name }) => {
        const res = d.mcpConfig.removeServer(name);
        d.log.info(`mcp server ${name} ${res.changed ? "removed from" : "not found in"} ${res.path}`);
        return res;
      },
      "mcp:customList": () => d.mcpCustom.list(),
      "mcp:customSave": ({ text, previousName }) => {
        const res = d.mcpCustom.saveJson(text, previousName);
        d.log.info(`mcp custom ${res.name} saved (disabled=${res.disabled}) store=${res.storePath}`);
        return res;
      },
      "mcp:customDelete": ({ name }) => {
        const res = d.mcpCustom.remove(name);
        d.log.info(`mcp custom ${name} deleted from ${res.storePath}`);
        return res;
      },
      "skills:list": () => {
        const ws = d.store.currentWorkspace?.path ?? null;
        return d.skills.list(ws);
      },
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
      "skills:delete": ({ name, scope }) => {
        const ws = d.store.currentWorkspace?.path ?? null;
        const res = d.skills.delete(name, scope, ws);
        d.log.info(`skill ${scope}:${name} deleted`);
        return res;
      },
      "skills:pickUpload": async () => {
        const win = d.window();
        const options = {
          properties: ["openFile" as const],
          filters: [{ name: "Skill", extensions: ["md"] }],
          title: "Select SKILL.md",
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
      "plugins:market": ({ refresh }) => d.plugins.market(Boolean(refresh)),
      "plugins:list": () => d.plugins.list(),
      "plugins:install": async ({ id }) => {
        const res = await d.plugins.install(id);
        d.log.info(`plugin ${id} installed enabled=${res.enabled}`);
        if (res.needsRestart) await d.daemon.restart();
        return res;
      },
      "plugins:enable": async ({ id }) => {
        const res = d.plugins.enable(id);
        if (res.needsRestart) await d.daemon.restart();
        return res;
      },
      "plugins:disable": async ({ id }) => {
        const res = d.plugins.disable(id);
        if (res.needsRestart) await d.daemon.restart();
        return res;
      },
      "plugins:uninstall": async ({ id }) => {
        const res = d.plugins.uninstall(id);
        if (res.needsRestart) await d.daemon.restart();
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
      "plugins:installPath": async ({ sourcePath }) => {
        const res = d.plugins.installFromPath(sourcePath);
        d.log.info(`plugin sideloaded from ${sourcePath} id=${res.id}`);
        if (res.needsRestart) await d.daemon.restart();
        return res;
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
          })),
        };
      },
      "experts:list": () => d.experts.list(),
      "experts:setActive": ({ id }) => d.experts.setActive(id),
    };
  }

  /** `ListMcpServers` with the `ListTools.mcp_servers` fallback for daemons predating MCP v2. */
  private async mcpList(): Promise<McpListView> {
    const client = await this.deps.daemon.ensureClient();
    const configPath = this.deps.mcpConfig.file;
    try {
      const res = await client.listMcpServers();
      return { source: "listMcpServers", servers: res.servers ?? [], configPath };
    } catch (e) {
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

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v).slice(0, 200);
  } catch {
    return String(v);
  }
}
