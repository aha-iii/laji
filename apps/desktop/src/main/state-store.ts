// `userData/state.json` persistence: atomic writes (temp file + rename) and a
// short debounce so a burst of UI changes results in one write.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopSettings } from "../shared/settings";
import type { PersistedState, RecentWorkspace, WindowBounds, WorkspaceSession } from "../shared/state";
import { addRecentWorkspace, dismissTaskKey, ensureWorkbenchInRecents, isWorkbenchWorkspace, parsePersistedState, removeRecentWorkspace, reorderRecentWorkspaces, serializeState } from "../shared/state";

const SAVE_DEBOUNCE_MS = 200;

export class StateStore {
  private state: PersistedState;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {
    this.state = parsePersistedState(readIfExists(file));
  }

  get snapshot(): PersistedState {
    return this.state;
  }

  get settings(): DesktopSettings {
    return this.state.settings;
  }

  get recentWorkspaces(): RecentWorkspace[] {
    return this.state.recentWorkspaces;
  }

  get dismissedTaskKeys(): string[] {
    return this.state.dismissedTaskKeys;
  }

  dismissTask(key: string): void {
    this.update({ ...this.state, dismissedTaskKeys: dismissTaskKey(this.state.dismissedTaskKeys, key) });
  }

  get currentWorkspace(): RecentWorkspace | null {
    const p = this.state.currentWorkspace;
    return p === null ? null : (this.state.recentWorkspaces.find((r) => r.path === p) ?? null);
  }

  setSettings(settings: DesktopSettings): void {
    this.update({ ...this.state, settings });
  }

  openWorkspace(p: string, nowMs = Date.now()): RecentWorkspace {
    const recentWorkspaces = addRecentWorkspace(this.state.recentWorkspaces, p, nowMs);
    this.update({ ...this.state, recentWorkspaces, currentWorkspace: p });
    const entry = recentWorkspaces.find((r) => r.path === p);
    return entry ?? recentWorkspaces[0]!;
  }

  /** Ensure `userData/workbench` exists as the pinned default space (Cursor Home equivalent). */
  ensureWorkbench(workbenchPath: string, nowMs = Date.now()): void {
    const recentWorkspaces = ensureWorkbenchInRecents(this.state.recentWorkspaces, workbenchPath, nowMs);
    this.update({ ...this.state, recentWorkspaces });
  }

  reorderWorkspaces(paths: string[]): void {
    const recentWorkspaces = reorderRecentWorkspaces(this.state.recentWorkspaces, paths);
    this.update({ ...this.state, recentWorkspaces });
  }

  removeWorkspace(p: string): void {
    const target = this.state.recentWorkspaces.find((r) => r.path === p);
    if (target && isWorkbenchWorkspace(target)) return;
    const recentWorkspaces = removeRecentWorkspace(this.state.recentWorkspaces, p);
    const sessions = { ...this.state.sessions };
    delete sessions[p];
    this.update({
      ...this.state,
      recentWorkspaces,
      sessions,
      currentWorkspace: this.state.currentWorkspace === p ? null : this.state.currentWorkspace,
    });
  }

  session(workspace: string): WorkspaceSession | null {
    return this.state.sessions[workspace] ?? null;
  }

  setSession(workspace: string, patch: Partial<WorkspaceSession>): void {
    const current = this.state.sessions[workspace] ?? {
      mode: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    };
    this.update({ ...this.state, sessions: { ...this.state.sessions, [workspace]: { ...current, ...patch } } });
  }

  setPanelWidth(width: number | null): void {
    this.update({ ...this.state, panelWidth: width });
  }

  get windowBounds(): WindowBounds | null {
    return this.state.windowBounds;
  }

  setWindowBounds(bounds: WindowBounds | null): void {
    this.update({ ...this.state, windowBounds: bounds });
  }

  /** Write immediately (used on quit). */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.write();
  }

  private update(next: PersistedState): void {
    this.state = next;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, SAVE_DEBOUNCE_MS);
  }

  private write(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, serializeState(this.state), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log.error(`state.json write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
