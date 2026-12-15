// Single persistence file: `User/settings.json` (preferences + `session`).

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopSettings } from "../shared/settings";
import {
  parseUserSettingsDocument,
  serializeUserSettingsDocument,
  userSettingsDocumentFromLegacyStateJson,
  type UserSettingsDocument,
} from "../shared/settings-file";
import type { AppPersistedState, PersistedState, RecentWorkspace, WindowBounds, WorkspaceSession } from "../shared/state";
import {
  addRecentWorkspace,
  defaultWorkbenchSession,
  dismissTaskKey,
  ensureWorkbenchInRecents,
  isWorkbenchWorkspace,
  reorderRecentWorkspaces,
  removeRecentWorkspace,
} from "../shared/state";
import { legacyStatePath, userSettingsPath } from "./user-data-paths";

const SAVE_DEBOUNCE_MS = 200;

export interface StateStoreOptions {
  userDataDir: string;
  log: Logger;
}

export class StateStore {
  private desktopSettings: DesktopSettings;
  private state: AppPersistedState;
  /** True when settings were loaded from either `User/settings.json` or legacy `state.json`. */
  readonly hadPersistedSettings: boolean;
  private readonly settingsFile: string;
  private readonly legacyStateFile: string;
  private readonly log: Logger;
  private timer: NodeJS.Timeout | null = null;
  /** 会话文档已变更（宿主用它把工具选择广播给 Laji Code）；由构造后注入。 */
  onChange: (() => void) | null = null;

  constructor(userDataDir: string, log: Logger);
  /** Tests: `settingsFile` is `User/settings.json` under the given directory. */
  constructor(settingsFile: string, log: Logger);
  constructor(userDataDirOrSettingsFile: string, log: Logger) {
    this.log = log;
    const isLegacyTestLayout = userDataDirOrSettingsFile.endsWith("settings.json");
    if (isLegacyTestLayout) {
      this.settingsFile = userDataDirOrSettingsFile;
      this.legacyStateFile = path.join(path.dirname(path.dirname(userDataDirOrSettingsFile)), "state.json");
    } else {
      this.settingsFile = userSettingsPath(userDataDirOrSettingsFile);
      this.legacyStateFile = legacyStatePath(userDataDirOrSettingsFile);
    }

    const loaded = this.loadInitialDocument();
    this.hadPersistedSettings = loaded.hadSettingsFileOnDisk || loaded.migratedFromLegacyState;
    this.desktopSettings = loaded.doc.settings;
    this.state = loaded.doc.session;
    if (loaded.migratedFromLegacyState) {
      this.log.info("migrated state.json into User/settings.json");
      this.flush();
      this.tryRemoveLegacyStateFile();
    } else if (loaded.upgradedSessionIntoSettings) {
      this.log.info("merged session into User/settings.json (v2)");
      this.flush();
      this.tryRemoveLegacyStateFile();
    } else if (!fs.existsSync(this.settingsFile)) {
      this.flush();
    }
  }

  get snapshot(): PersistedState {
    return { ...this.state, settings: this.desktopSettings };
  }

  get settings(): DesktopSettings {
    return this.desktopSettings;
  }

  get recentWorkspaces(): RecentWorkspace[] {
    return this.state.recentWorkspaces;
  }

  get dismissedTaskKeys(): string[] {
    return this.state.dismissedTaskKeys;
  }

  get skillBindingsSeen(): string[] {
    return this.state.skillBindingsSeen ?? [];
  }

  setSkillBindingsSeen(list: readonly string[]): void {
    this.updateSession({ ...this.state, skillBindingsSeen: [...list] });
  }

  get currentWorkspace(): RecentWorkspace | null {
    const p = this.state.currentWorkspace;
    return p === null ? null : (this.state.recentWorkspaces.find((r) => r.path === p) ?? null);
  }

  dismissTask(key: string): void {
    this.updateSession({ ...this.state, dismissedTaskKeys: dismissTaskKey(this.state.dismissedTaskKeys, key) });
  }

  setSettings(next: DesktopSettings): void {
    this.desktopSettings = next;
    this.scheduleWrite();
  }

  openWorkspace(p: string, nowMs = Date.now()): RecentWorkspace {
    const recentWorkspaces = addRecentWorkspace(this.state.recentWorkspaces, p, nowMs);
    this.updateSession({ ...this.state, recentWorkspaces, currentWorkspace: p });
    const entry = recentWorkspaces.find((r) => r.path === p);
    return entry ?? recentWorkspaces[0]!;
  }

  ensureWorkbench(workbenchPath: string, nowMs = Date.now()): void {
    const recentWorkspaces = ensureWorkbenchInRecents(this.state.recentWorkspaces, workbenchPath, nowMs);
    this.updateSession({ ...this.state, recentWorkspaces });
  }

  ensureDefaultWorkbench(workbenchPath: string, nowMs = Date.now()): RecentWorkspace {
    const recentWorkspaces = ensureWorkbenchInRecents(this.state.recentWorkspaces, workbenchPath, nowMs);
    const stored = this.state.currentWorkspace;
    const resolved =
      stored === null ? null : recentWorkspaces.find((r) => r.path === stored) ?? null;
    const currentWorkspace = resolved?.path ?? workbenchPath;
    this.updateSession({ ...this.state, recentWorkspaces, currentWorkspace });
    if (currentWorkspace === workbenchPath && !this.session(workbenchPath)) {
      this.setSession(workbenchPath, defaultWorkbenchSession());
    }
    return recentWorkspaces.find((r) => r.path === currentWorkspace)!;
  }

  reorderWorkspaces(paths: string[]): void {
    const recentWorkspaces = reorderRecentWorkspaces(this.state.recentWorkspaces, paths);
    this.updateSession({ ...this.state, recentWorkspaces });
  }

  removeWorkspace(p: string): void {
    const target = this.state.recentWorkspaces.find((r) => r.path === p);
    if (target && isWorkbenchWorkspace(target)) return;
    const recentWorkspaces = removeRecentWorkspace(this.state.recentWorkspaces, p);
    const sessions = { ...this.state.sessions };
    delete sessions[p];
    this.updateSession({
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
      toolSurface: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    };
    this.updateSession({ ...this.state, sessions: { ...this.state.sessions, [workspace]: { ...current, ...patch } } });
  }

  setPanelWidth(width: number | null): void {
    this.updateSession({ ...this.state, panelWidth: width });
  }

  get windowBounds(): WindowBounds | null {
    return this.state.windowBounds;
  }

  setWindowBounds(bounds: WindowBounds | null): void {
    this.updateSession({ ...this.state, windowBounds: bounds });
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writeNow();
  }

  private loadInitialDocument(): {
    doc: UserSettingsDocument;
    migratedFromLegacyState: boolean;
    upgradedSessionIntoSettings: boolean;
    hadSettingsFileOnDisk: boolean;
  } {
    const settingsText = readIfExists(this.settingsFile);
    const legacyText = readIfExists(this.legacyStateFile);
    const hadSettingsFileOnDisk = settingsText !== null;

    if (settingsText !== null) {
      const doc = parseUserSettingsDocument(settingsText);
      const hasSession = legacyText === null ? this.fileHasSessionBlock(settingsText) : true;
      if (!hasSession && legacyText !== null) {
        const fromLegacy = userSettingsDocumentFromLegacyStateJson(legacyText);
        return {
          doc: {
            settings: doc.settings,
            session: fromLegacy.session,
          },
          migratedFromLegacyState: false,
          upgradedSessionIntoSettings: true,
          hadSettingsFileOnDisk,
        };
      }
      return { doc, migratedFromLegacyState: false, upgradedSessionIntoSettings: false, hadSettingsFileOnDisk };
    }

    if (legacyText !== null) {
      return {
        doc: userSettingsDocumentFromLegacyStateJson(legacyText),
        migratedFromLegacyState: true,
        upgradedSessionIntoSettings: false,
        hadSettingsFileOnDisk: false,
      };
    }

    return {
      doc: parseUserSettingsDocument(null),
      migratedFromLegacyState: false,
      upgradedSessionIntoSettings: false,
      hadSettingsFileOnDisk: false,
    };
  }

  private fileHasSessionBlock(text: string): boolean {
    try {
      const o = JSON.parse(text) as Record<string, unknown>;
      return o.session !== undefined && o.session !== null;
    } catch {
      return false;
    }
  }

  private tryRemoveLegacyStateFile(): void {
    try {
      if (fs.existsSync(this.legacyStateFile)) fs.unlinkSync(this.legacyStateFile);
    } catch (e) {
      this.log.warn(
        `could not remove legacy state.json: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private updateSession(next: AppPersistedState): void {
    this.state = next;
    this.scheduleWrite();
    this.onChange?.();
  }

  private scheduleWrite(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeNow();
    }, SAVE_DEBOUNCE_MS);
  }

  private writeNow(): void {
    try {
      fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
      const tmp = `${this.settingsFile}.${process.pid}.tmp`;
      const body = serializeUserSettingsDocument({ settings: this.desktopSettings, session: this.state });
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, this.settingsFile);
    } catch (e) {
      this.log.error(`settings.json write failed: ${e instanceof Error ? e.message : String(e)}`);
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
