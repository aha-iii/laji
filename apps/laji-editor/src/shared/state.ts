// Persisted UI state (`userData/state.json`): recent workspaces, the workspace
// shown in the window, and per-workspace session memory (mode / model / parent
// run) so reopening the app continues where the user left off. Pure functions
// only; main/state-store.ts does the file I/O.

import type { UiMode, UiToolSurface } from "@laji/client-core/shared/model";

import type { DesktopSettings } from "./settings";
import { DEFAULT_SETTINGS, normalizeSettings } from "./settings";

export const STATE_FILE_VERSION = 1;
/** Sidebar "spaces" list length; oldest entries drop off. */
export const MAX_RECENT_WORKSPACES = 20;
/** Cap for dismissed sidebar tasks persisted in state.json. */
export const MAX_DISMISSED_TASKS = 500;
/** Subdirectory under Electron `userData` for the built-in default space. */
export const WORKBENCH_DIR_NAME = "workbench";

export type WorkspaceKind = "workbench" | "folder";

export interface RecentWorkspace {
  /** Absolute path as given by the OS dialog (not canonicalised; the daemon canonicalises on CreateRun). */
  path: string;
  /** Last path segment, shown in the sidebar. Overridden in UI for `kind: workbench`. */
  name: string;
  lastOpenedMs: number;
  /** Built-in scratch space (`userData/workbench`); pinned first and not removable. */
  kind?: WorkspaceKind;
}

export interface WorkspaceSession {
  mode: UiMode | null;
  toolSurface: UiToolSurface | null;
  modelId: string | null;
  /** Continue-from anchor for the blank composer; not the sidebar selection. */
  parentRunId: string | null;
  /** Sidebar-selected task (`sessionTaskRuns` row id); drives middle-pane replay on reload. */
  selectedSessionRootRunId: string | null;
  /** Workspace-bound skills applied to new tasks by default (names from skills registry). */
  defaultSkills?: string[];
  /** Workspace-bound MCP connectors applied to new tasks by default. */
  defaultConnectors?: string[];
  /** Per sidebar task (session root run id or draft id) composer tool picks; overrides workspace defaults. */
  taskToolDefaults?: Record<string, TaskToolSelection>;
}

/** Skills / MCP selected in one task's composer; empty arrays mean explicitly cleared for that task. */
export interface TaskToolSelection {
  skills: string[];
  connectors: string[];
}

export interface PersistedState {
  version: number;
  settings: DesktopSettings;
  recentWorkspaces: RecentWorkspace[];
  currentWorkspace: string | null;
  /** Keyed by workspace path. */
  sessions: Record<string, WorkspaceSession>;
  /** Sidebar tasks hidden by the user (`sessionTaskKey` from run-list.ts). */
  dismissedTaskKeys: string[];
  /** Right-hand panel width in px; null = default. */
  panelWidth: number | null;
  /** Last window geometry; null = electron defaults (first launch or file predating the field). */
  windowBounds: WindowBounds | null;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

export const DEFAULT_STATE: PersistedState = {
  version: STATE_FILE_VERSION,
  settings: DEFAULT_SETTINGS,
  recentWorkspaces: [],
  currentWorkspace: null,
  sessions: {},
  dismissedTaskKeys: [],
  panelWidth: null,
  windowBounds: null,
};

/** Smallest geometry accepted from state.json; matches the window's `minWidth` / `minHeight`. */
export const WINDOW_MIN_WIDTH = 960;
export const WINDOW_MIN_HEIGHT = 600;

/** Remembered bounds are only reused when at least part of the window would be visible on a current display. */
export function boundsOnScreen(bounds: WindowBounds | null, displays: ReadonlyArray<{ bounds: { x: number; y: number; width: number; height: number } }>): WindowBounds | null {
  if (!bounds) return null;
  const visible = displays.some((d) => {
    const r = d.bounds;
    return bounds.x < r.x + r.width && bounds.x + bounds.width > r.x && bounds.y < r.y + r.height && bounds.y + bounds.height > r.y;
  });
  return visible ? bounds : null;
}

/** Validate persisted geometry: every field numeric and the size at least the window minimum. */
export function normalizeWindowBounds(raw: unknown): WindowBounds | null {
  if (raw === null || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
  const x = num(b.x);
  const y = num(b.y);
  const width = num(b.width);
  const height = num(b.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < WINDOW_MIN_WIDTH || height < WINDOW_MIN_HEIGHT) return null;
  return { x, y, width, height, maximized: b.maximized === true };
}

export function workspaceName(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  // Root ("/", "C:\") has no last segment; show the path itself.
  if (trimmed === "") return p;
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = i < 0 ? trimmed : trimmed.slice(i + 1);
  return name === "" ? trimmed : name;
}

/** Parse state.json text; malformed or foreign content yields defaults (never throws: a bad file must not block startup). */
export function parsePersistedState(text: string | null): PersistedState {
  if (text === null || text.trim() === "") return { ...DEFAULT_STATE };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ...DEFAULT_STATE };
  }
  return normalizePersistedState(raw);
}

export function normalizePersistedState(raw: unknown): PersistedState {
  if (raw === null || typeof raw !== "object") return { ...DEFAULT_STATE };
  const o = raw as Record<string, unknown>;
  const recents: RecentWorkspace[] = Array.isArray(o.recentWorkspaces)
    ? o.recentWorkspaces
        .filter((r): r is Record<string, unknown> => r !== null && typeof r === "object")
        .filter((r) => typeof r.path === "string" && r.path !== "")
        .map((r): RecentWorkspace => ({
          path: r.path as string,
          name: typeof r.name === "string" && r.name !== "" ? r.name : workspaceName(r.path as string),
          lastOpenedMs: typeof r.lastOpenedMs === "number" ? r.lastOpenedMs : 0,
          kind: r.kind === "workbench" ? "workbench" : "folder",
        }))
        .slice(0, MAX_RECENT_WORKSPACES)
    : [];
  const sessions: Record<string, WorkspaceSession> = {};
  if (o.sessions !== null && typeof o.sessions === "object") {
    for (const [k, v] of Object.entries(o.sessions as Record<string, unknown>)) {
      if (v === null || typeof v !== "object") continue;
      const s = v as Record<string, unknown>;
      const taskToolDefaults = normalizeTaskToolDefaultsMap(s.taskToolDefaults);
      sessions[k] = {
        mode: s.mode === "ask" || s.mode === "auto" || s.mode === "plan" ? s.mode : null,
        toolSurface:
          s.toolSurface === "chat" || s.toolSurface === "code" || s.toolSurface === "auto"
            ? s.toolSurface
            : null,
        modelId: typeof s.modelId === "string" ? s.modelId : null,
        parentRunId: typeof s.parentRunId === "string" && s.parentRunId !== "" ? s.parentRunId : null,
        selectedSessionRootRunId:
          typeof s.selectedSessionRootRunId === "string" && s.selectedSessionRootRunId !== ""
            ? s.selectedSessionRootRunId
            : null,
        defaultSkills: stringArrayField(s.defaultSkills),
        defaultConnectors: stringArrayField(s.defaultConnectors),
        ...(taskToolDefaults ? { taskToolDefaults } : {}),
      };
    }
  }
  const current = typeof o.currentWorkspace === "string" && o.currentWorkspace !== "" ? o.currentWorkspace : null;
  const dismissedTaskKeys = Array.isArray(o.dismissedTaskKeys)
    ? o.dismissedTaskKeys.filter((k): k is string => typeof k === "string" && k.includes("\0")).slice(-MAX_DISMISSED_TASKS)
    : [];
  return {
    version: STATE_FILE_VERSION,
    settings: normalizeSettings(o.settings),
    recentWorkspaces: recents,
    // The current workspace must be in the recents list so the sidebar can render it.
    currentWorkspace: current !== null && recents.some((r) => r.path === current) ? current : null,
    sessions,
    dismissedTaskKeys,
    panelWidth: typeof o.panelWidth === "number" && o.panelWidth > 0 ? o.panelWidth : null,
    windowBounds: normalizeWindowBounds(o.windowBounds),
  };
}

/** Append a dismissed sidebar task key; newest entries win when over cap. */
export function dismissTaskKey(list: readonly string[], key: string, max = MAX_DISMISSED_TASKS): string[] {
  if (key === "" || !key.includes("\0")) return [...list];
  const next = list.filter((k) => k !== key);
  next.push(key);
  if (next.length <= max) return next;
  return next.slice(next.length - max);
}

/** Move (or insert) `path` without reordering the sidebar; new folders append at the end. */
export function addRecentWorkspace(
  list: readonly RecentWorkspace[],
  path: string,
  nowMs: number,
  max = MAX_RECENT_WORKSPACES,
  kind: WorkspaceKind = "folder",
): RecentWorkspace[] {
  const idx = list.findIndex((r) => r.path === path);
  if (idx >= 0) {
    return list.map((r, i) => (i === idx ? { ...r, lastOpenedMs: nowMs } : r));
  }
  return trimRecentWorkspaces([...list, { path, name: workspaceName(path), lastOpenedMs: nowMs, kind }], max);
}

/** Pin the built-in workbench space at index 0 (Cursor Home equivalent). */
export function ensureWorkbenchInRecents(list: readonly RecentWorkspace[], workbenchPath: string, nowMs: number): RecentWorkspace[] {
  const folders = list.filter((r) => r.kind !== "workbench" && r.path !== workbenchPath);
  const existing = list.find((r) => r.kind === "workbench");
  const workbench: RecentWorkspace = existing
    ? { ...existing, path: workbenchPath, kind: "workbench" }
    : { path: workbenchPath, name: WORKBENCH_DIR_NAME, lastOpenedMs: nowMs, kind: "workbench" };
  return trimRecentWorkspaces([workbench, ...folders], MAX_RECENT_WORKSPACES);
}

/** Reorder folder spaces; workbench (if present) always stays first. */
export function reorderRecentWorkspaces(list: readonly RecentWorkspace[], paths: string[]): RecentWorkspace[] {
  const byPath = new Map(list.map((r) => [r.path, r]));
  const workbench = list.find((r) => r.kind === "workbench") ?? null;
  const ordered: RecentWorkspace[] = [];
  for (const p of paths) {
    const entry = byPath.get(p);
    if (!entry || entry.kind === "workbench") continue;
    ordered.push(entry);
    byPath.delete(p);
  }
  for (const r of list) {
    if (r.kind !== "workbench" && byPath.has(r.path)) ordered.push(r);
  }
  return workbench ? [workbench, ...ordered] : ordered;
}

export function isWorkbenchWorkspace(ws: Pick<RecentWorkspace, "kind">): boolean {
  return ws.kind === "workbench";
}

function trimRecentWorkspaces(list: RecentWorkspace[], max: number): RecentWorkspace[] {
  if (list.length <= max) return list;
  const workbench = list.find((r) => r.kind === "workbench") ?? null;
  const folders = list.filter((r) => r.kind !== "workbench");
  while ((workbench ? 1 : 0) + folders.length > max) {
    folders.shift();
  }
  return workbench ? [workbench, ...folders] : folders;
}

export function removeRecentWorkspace(list: readonly RecentWorkspace[], path: string): RecentWorkspace[] {
  const target = list.find((r) => r.path === path);
  if (target && isWorkbenchWorkspace(target)) return [...list];
  return list.filter((r) => r.path !== path);
}

export function serializeState(state: PersistedState): string {
  return JSON.stringify(state, null, 2);
}

function stringArrayField(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return out.length > 0 ? out : undefined;
}

/** Skills / MCP names bound to a workspace session; empty arrays mean explicitly cleared. */
export function workspaceToolDefaults(session: WorkspaceSession | null | undefined): {
  skills: string[];
  connectors: string[];
} {
  return {
    skills: session?.defaultSkills ?? [],
    connectors: session?.defaultConnectors ?? [],
  };
}

function normalizeTaskToolDefaultsMap(raw: unknown): Record<string, TaskToolSelection> | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const out: Record<string, TaskToolSelection> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== "string" || k.trim() === "" || v === null || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    out[k] = {
      skills: Array.isArray(o.skills)
        ? o.skills.filter((n): n is string => typeof n === "string" && n.trim() !== "")
        : [],
      connectors: Array.isArray(o.connectors)
        ? o.connectors.filter((n): n is string => typeof n === "string" && n.trim() !== "")
        : [],
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Composer chips for one sidebar task; falls back to workspace defaults when the task has no saved pick. */
export function composerToolSelection(
  session: WorkspaceSession | null | undefined,
  taskId: string | null,
  workspaceDefaults: { skills: string[]; connectors: string[] },
): TaskToolSelection {
  if (taskId && session?.taskToolDefaults?.[taskId]) {
    return session.taskToolDefaults[taskId];
  }
  return { skills: [...workspaceDefaults.skills], connectors: [...workspaceDefaults.connectors] };
}

/** Merge a partial tool pick for one task id into a workspace session record. */
export function patchTaskToolSelection(
  session: WorkspaceSession,
  taskId: string,
  patch: Partial<TaskToolSelection>,
  workspaceDefaults: { skills: string[]; connectors: string[] },
): WorkspaceSession {
  const prev = session.taskToolDefaults?.[taskId];
  const base = prev ?? {
    skills: [...workspaceDefaults.skills],
    connectors: [...workspaceDefaults.connectors],
  };
  const next: TaskToolSelection = {
    skills: patch.skills !== undefined ? [...patch.skills] : base.skills,
    connectors: patch.connectors !== undefined ? [...patch.connectors] : base.connectors,
  };
  return {
    ...session,
    taskToolDefaults: { ...session.taskToolDefaults, [taskId]: next },
  };
}

/** Copy saved composer tools when a draft row becomes a real session root after the first send. */
export function migrateTaskToolSelection(
  session: WorkspaceSession,
  fromTaskId: string,
  toTaskId: string,
): WorkspaceSession {
  const from = session.taskToolDefaults?.[fromTaskId];
  if (!from || session.taskToolDefaults?.[toTaskId]) return session;
  const map = { ...session.taskToolDefaults, [toTaskId]: from };
  delete map[fromTaskId];
  return { ...session, taskToolDefaults: map };
}

/** Drop per-task tool memory when a sidebar task is dismissed. */
export function removeTaskToolSelection(session: WorkspaceSession, taskId: string): WorkspaceSession {
  if (!session.taskToolDefaults?.[taskId]) return session;
  const map = { ...session.taskToolDefaults };
  delete map[taskId];
  return { ...session, taskToolDefaults: Object.keys(map).length > 0 ? map : undefined };
}
