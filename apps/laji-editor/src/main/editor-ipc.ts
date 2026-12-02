// Minimal IPC for Laji Editor — files, workspace, terminal, settings. No agent session.

import { dialog, ipcMain, shell } from "electron";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import { describeError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type {
  DesktopEvent,
  DesktopInvokeMap,
  InvokeMethod,
  InvokeParams,
  InvokeResponse,
  InvokeResult,
  WorkspaceState,
} from "../shared/desktop-messages";
import { IPC_CHANNELS, decodeInvokeRequest } from "../shared/desktop-messages";
import { normalizeSettings } from "../shared/settings";
import { workspaceName, workspaceToolDefaults } from "../shared/state";
import { focusAgent } from "./agent-bridge";
import type { WorkspaceFiles } from "./files";
import type { StateStore } from "./state-store";
import type { TerminalManager } from "./terminal";

const FILE_SEARCH_MAX = 200;

export interface EditorIpcDeps {
  window: () => BrowserWindow | null;
  store: StateStore;
  files: WorkspaceFiles;
  terminals: TerminalManager;
  appInfo: () => DesktopInvokeMap["app:info"]["result"];
  log: Logger;
}

type Handlers = { [M in InvokeMethod]: (params: InvokeParams<M>) => Promise<InvokeResult<M>> | InvokeResult<M> };

function insideOrThrow(root: string, rel: string): string {
  const abs = fs.realpathSync(root);
  const normalized = path.normalize(path.join(abs, rel));
  if (!normalized.startsWith(abs)) throw new Error("path outside workspace");
  return normalized;
}

export class EditorIpcHub {
  private readonly handlers: Handlers;

  constructor(private readonly deps: EditorIpcDeps) {
    this.handlers = this.buildHandlers();
  }

  install(): void {
    ipcMain.handle(IPC_CHANNELS.invoke, (event, raw) => this.onInvoke(event, raw));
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

  openWorkspace(p: string): void {
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`not a directory: ${p}`);
    this.deps.store.openWorkspace(p);
    this.pushDesktop({ type: "workspace", state: this.workspaceState() });
  }

  openFile(relPath: string, line?: number): void {
    this.pushDesktop({ type: "openFile", path: relPath, line });
  }

  private trusted(sender: WebContents): boolean {
    const win = this.deps.window();
    return win !== null && !win.isDestroyed() && sender.id === win.webContents.id;
  }

  private requireWorkspace(): string {
    const root = this.deps.store.currentWorkspace?.path;
    if (!root) throw new Error("no workspace selected");
    return root;
  }

  private async onInvoke(event: IpcMainInvokeEvent, raw: unknown): Promise<InvokeResponse<unknown>> {
    if (!this.trusted(event.sender)) return { ok: false, error: "untrusted sender" };
    const req = decodeInvokeRequest(raw);
    if (!req) return { ok: false, error: "malformed request" };
    try {
      const handler = this.handlers[req.method] as (p: unknown) => Promise<unknown> | unknown;
      if (!handler) return { ok: false, error: `unsupported method: ${req.method}` };
      const result = await handler(req.params);
      return { ok: true, result: result ?? null };
    } catch (e) {
      const text = describeError(e);
      this.deps.log.error(`${req.method}: ${text}`);
      return { ok: false, error: text };
    }
  }

  private buildHandlers(): Handlers {
    const d = this.deps;
    const unsupported = () => {
      throw new Error("not available in Laji Editor");
    };
    const base = {
      "app:info": () => d.appInfo(),
      "workspace:state": () => this.workspaceState(),
      "workspace:pick": async () => {
        const win = d.window();
        const options = { properties: ["openDirectory" as const, "createDirectory" as const], title: "Select workspace" };
        const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null);
      },
      "workspace:open": ({ path: p }) => {
        this.openWorkspace(p);
        return this.workspaceState();
      },
      "workspace:remove": ({ path: p }) => {
        d.store.removeWorkspace(p);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "workspace:reorder": ({ paths }) => {
        d.store.reorderWorkspaces(paths);
        const state = this.workspaceState();
        this.pushDesktop({ type: "workspace", state });
        return state;
      },
      "files:search": async ({ query, limit }) => {
        const root = this.requireWorkspace();
        return d.files.search(root, query, Math.min(FILE_SEARCH_MAX, Math.max(1, Math.floor(limit))));
      },
      "files:tree": ({ dir }) => d.files.tree(this.requireWorkspace(), dir),
      "files:read": ({ path: p }) => d.files.read(this.requireWorkspace(), p),
      "files:readBlob": ({ path: p }) => d.files.readBlob(this.requireWorkspace(), p),
      "files:openExternal": async ({ path: p }) => {
        const err = await shell.openPath(insideOrThrow(this.requireWorkspace(), p));
        if (err !== "") throw new Error(err);
        return true;
      },
      "files:revealInFolder": ({ path: p }) => {
        shell.showItemInFolder(insideOrThrow(this.requireWorkspace(), p));
        return true;
      },
      "settings:get": () => d.store.settings,
      "settings:set": ({ settings }) => {
        const normalized = normalizeSettings(settings);
        d.store.setSettings(normalized);
        this.pushDesktop({ type: "settings", settings: normalized });
        return normalized;
      },
      "terminal:create": ({ cols, rows }) => {
        const root = this.requireWorkspace();
        return d.terminals.create(root, cols, rows);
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
        await focusAgent(workspace);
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
}
