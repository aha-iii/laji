// Persisted app session (`userData/state.json`): workspaces, window chrome, per-workspace
// session memory. User preferences live in `User/settings.json` (see settings-file.ts).
// Pure functions only; main/state-store.ts writes `User/settings.json`.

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
  /** Composer 沙箱 scope；与 mode 分开持久化。 */
  sandboxScope?: import("@laji/client-core/shared/run-policy").UiSandboxScope | null;
  /** Composer 记忆档位；daemon proto 落地前仅会话层生效。 */
  memoryPolicy?: import("@laji/client-core/shared/run-policy").UiMemoryPolicy | null;
  toolSurface: import("@laji/client-core/shared/model").UiToolSurface | null;
  modelId: string | null;
  /** 本工作区选中的思考档位（budget tokens）；null/缺省 = 未显式选择，回落默认极速。 */
  globalEffort?: number | null;
  /** 本工作区按 composer 模型 id 记忆的档位覆盖（id → budget tokens）。 */
  modelEfforts?: Record<string, number>;
  /** Continue-from anchor for the blank composer; not the sidebar selection. */
  parentRunId: string | null;
  /** Sidebar-selected task (`sessionTaskRuns` row id); drives middle-pane replay on reload. */
  selectedSessionRootRunId: string | null;
  /** Workspace-bound skills applied to new tasks by default (names from skills registry). */
  defaultSkills?: string[];
  /** Workspace-bound MCP connectors applied to new tasks by default. */
  defaultConnectors?: string[];
  /** Workspace-bound experts applied to new tasks by default (ids from installed experts). */
  defaultExperts?: string[];
  /** Per sidebar task (session root run id or draft id) composer tool picks; overrides workspace defaults. */
  taskToolDefaults?: Record<string, TaskToolSelection>;
  /** User-renamed sidebar labels keyed by session root run id. */
  taskTitles?: Record<string, string>;
  /** Sidebar tasks the user pinned: session root run ids, shown above the rest of this workspace. */
  pinnedTaskIds?: string[];
  /** Sidebar tasks the user archived: hidden from the list, reachable from the「已归档」group. */
  archivedTaskIds?: string[];
}

/** Skills / MCP / experts selected in one task's composer; empty arrays mean explicitly cleared for that task. */
export interface TaskToolSelection {
  skills: string[];
  connectors: string[];
  experts: string[];
}

/** Written to `state.json` (no user preferences). */
export interface AppPersistedState {
  version: number;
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
  /** 全局技能名清单：这些名字已经自动补进过所有 Agent 空间的 defaultSkills。
   *  之后用户把某个技能从所有空间取消后，不能被自动勾回去（取消是唯一关闭方式）。 */
  skillBindingsSeen?: string[];
}

/** In-memory merge used by IPC/tests; settings are loaded from `User/settings.json`. */
export interface PersistedState extends AppPersistedState {
  settings: DesktopSettings;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

export const DEFAULT_APP_STATE: AppPersistedState = {
  version: STATE_FILE_VERSION,
  recentWorkspaces: [],
  currentWorkspace: null,
  sessions: {},
  dismissedTaskKeys: [],
  panelWidth: null,
  windowBounds: null,
};

export const DEFAULT_STATE: PersistedState = {
  ...DEFAULT_APP_STATE,
  settings: DEFAULT_SETTINGS,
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

/** Legacy `settings` embedded in old state.json (pre–User/settings.json). */
export function legacySettingsFromStateRaw(raw: unknown): DesktopSettings | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (!("settings" in o)) return null;
  return normalizeSettings(o.settings);
}

/** Parse state.json text; malformed content yields defaults (never throws). Ignores embedded `settings`. */
export function parseAppPersistedState(text: string | null): AppPersistedState {
  if (text === null || text.trim() === "") return { ...DEFAULT_APP_STATE };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ...DEFAULT_APP_STATE };
  }
  return normalizeAppPersistedState(raw);
}

/** Full snapshot (app + settings) for tests and one-shot imports of legacy state.json. */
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

export function normalizeAppPersistedState(raw: unknown): AppPersistedState {
  if (raw === null || typeof raw !== "object") return { ...DEFAULT_APP_STATE };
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
      const modelEfforts = normalizeEffortMap(s.modelEfforts);
      sessions[k] = {
        mode: s.mode === "ask" || s.mode === "auto" || s.mode === "plan" ? s.mode : null,
        toolSurface:
          s.toolSurface === "chat" || s.toolSurface === "code" || s.toolSurface === "auto"
            ? s.toolSurface
            : null,
        modelId: typeof s.modelId === "string" ? s.modelId : null,
        // 只有真正记过档位才落字段：老存档的归一化形状保持不变，`null` 与缺失等价。
        ...(typeof s.globalEffort === "number" && Number.isFinite(s.globalEffort) && s.globalEffort > 0
          ? { globalEffort: Math.round(s.globalEffort) }
          : {}),
        ...(modelEfforts ? { modelEfforts } : {}),
        parentRunId: typeof s.parentRunId === "string" && s.parentRunId !== "" ? s.parentRunId : null,
        selectedSessionRootRunId:
          typeof s.selectedSessionRootRunId === "string" && s.selectedSessionRootRunId !== ""
            ? s.selectedSessionRootRunId
            : null,
        defaultSkills: stringArrayField(s.defaultSkills),
        defaultConnectors: stringArrayField(s.defaultConnectors),
        defaultExperts: stringArrayField(s.defaultExperts),
        ...(taskToolDefaults ? { taskToolDefaults } : {}),
        ...(normalizeTaskTitlesMap(s.taskTitles) ? { taskTitles: normalizeTaskTitlesMap(s.taskTitles) } : {}),
        ...(normalizeTaskIdList(s.pinnedTaskIds) ? { pinnedTaskIds: normalizeTaskIdList(s.pinnedTaskIds) } : {}),
        ...(normalizeTaskIdList(s.archivedTaskIds) ? { archivedTaskIds: normalizeTaskIdList(s.archivedTaskIds) } : {}),
      };
    }
  }
  const current = typeof o.currentWorkspace === "string" && o.currentWorkspace !== "" ? o.currentWorkspace : null;
  const dismissedTaskKeys = Array.isArray(o.dismissedTaskKeys)
    ? o.dismissedTaskKeys.filter((k): k is string => typeof k === "string" && k.includes("\0")).slice(-MAX_DISMISSED_TASKS)
    : [];
  return {
    version: STATE_FILE_VERSION,
    recentWorkspaces: recents,
    // The current workspace must be in the recents list so the sidebar can render it.
    currentWorkspace: current !== null && recents.some((r) => r.path === current) ? current : null,
    sessions,
    dismissedTaskKeys,
    panelWidth: typeof o.panelWidth === "number" && o.panelWidth > 0 ? o.panelWidth : null,
    windowBounds: normalizeWindowBounds(o.windowBounds),
    ...(Array.isArray(o.skillBindingsSeen)
      ? {
          skillBindingsSeen: o.skillBindingsSeen
            .filter((n): n is string => typeof n === "string" && n.trim() !== "")
            .slice(-2000),
        }
      : {}),
  };
}

export function normalizePersistedState(raw: unknown): PersistedState {
  const app = normalizeAppPersistedState(raw);
  const legacy =
    raw !== null && typeof raw === "object" ? legacySettingsFromStateRaw(raw) : null;
  return {
    ...app,
    settings: legacy ?? DEFAULT_SETTINGS,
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

/** Insert a new workspace at the top of folder spaces; re-opening keeps the sidebar order (Workbench stays pinned first). */
export function addRecentWorkspace(
  list: readonly RecentWorkspace[],
  path: string,
  nowMs: number,
  max = MAX_RECENT_WORKSPACES,
  kind: WorkspaceKind = "folder",
): RecentWorkspace[] {
  const idx = list.findIndex((r) => r.path === path);
  if (idx >= 0) {
    // Bump only `lastOpenedMs`; the sidebar order is manual (drag) plus insertion, so
    // opening an existing workspace must not jump it to the top.
    return trimRecentWorkspaces(
      list.map((r, i) => (i === idx ? { ...r, lastOpenedMs: nowMs } : r)),
      max,
    );
  }
  const entry: RecentWorkspace = { path, name: workspaceName(path), lastOpenedMs: nowMs, kind };
  const workbench = list.find((r) => r.kind === "workbench") ?? null;
  const rest = list.filter((r) => r.kind !== "workbench" && r.path !== path);
  const folders = [entry, ...rest];
  const next = workbench ? [workbench, ...folders] : folders;
  return trimRecentWorkspaces(next, max);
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

/** True when `root` is the built-in scratch space (`userData/workbench`). */
export function isWorkbenchPath(root: string): boolean {
  const norm = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm.endsWith(`/${WORKBENCH_DIR_NAME}`);
}

/**
 * True when `root` is the desktop pet's own space: `<userData>/Pet` itself or one of the
 * per-pet folders under it (`<userData>/Pet/<角色 id>`).
 *
 * 这个目录里的会话走 `TOOL_SURFACE_COMPANION`：独立词面 + 白名单工具面。判定放在
 * 「路径是不是 Pet 目录（或它的一层子目录）」上，而不是「这次是不是宠物发起的」——
 * 用户从侧边栏点进 Pet 空间手打一句，得到的也该是同一个伙伴，而不是突然变成工程助手。
 *
 * 注意命名分层：**面**叫 companion（能力维度），**这个目录**叫 Pet（产品形态，
 * 桌宠的存档地，改名会丢用户的人设文件与会话历史）；宠物自己的一格是 `Pet/<id>`，
 * 侧栏标题取末段，所以每组显示的是那只桌宠的名字而不是笼统的「Pet」。
 *
 * 必须从 `companionSpaceRoot` 起算（大小写/分隔符归一后），且只认**一层**子目录：
 * 只按末段 "Pet" 比对会把用户自己的 `D:/projects/pet` 也算成伙伴空间，那等于悄悄
 * 换掉人家项目的 agent 人格；认多层则会把 `Pet/x/y` 这种文件路径也当成工作区。
 */
export function isCompanionSpacePath(root: string | null, companionSpaceRoot: string): boolean {
  if (!root) return false;
  const target = normalizeSpacePath(root);
  const base = normalizeSpacePath(companionSpaceRoot);
  if (target === base) return true;
  const prefix = `${base}/`;
  if (!target.startsWith(prefix)) return false;
  const rest = target.slice(prefix.length);
  return rest !== "" && !rest.includes("/");
}

function normalizeSpacePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 这个工作区是否该出现在 Agent 视图（侧栏「工作区 / 会话」、命令面板、更多工作区）。
 *
 * 桌宠的 `Pet` 空间是宠物自己的存档地：那里的会话归桌宠窗口，倒进 Agent 视图只会在
 * 「更多工作区」里堆一格 `shenshen`、在「更多会话」里塞满「用 pet-hands…」。默认不列。
 *
 * 唯一例外是用户此刻正停在那里面（宠物带着一条会话跳进 Agent 看对话）：那时留一格，
 * 否则侧栏连「我现在在哪」都不显示。切走之后它自动回到隐藏状态，不需要额外清理。
 */
export function isAgentVisibleSpacePath(
  root: string | null,
  companionSpaceRoot: string,
  currentRoot: string | null,
): boolean {
  if (!root) return false;
  if (!isCompanionSpacePath(root, companionSpaceRoot)) return true;
  if (!currentRoot || !isCompanionSpacePath(currentRoot, companionSpaceRoot)) return false;
  return normalizeSpacePath(root) === normalizeSpacePath(currentRoot);
}

/**
 * Per-workspace default composer tool surface when the user has not chosen one yet.
 *
 * Workbench 以前固定落在 chat 面（零仓库工具，只能聊和联网）。这让默认工作区
 * 「不能读写文件」——它本身只是一个普通文件夹，所以现在和别的文件夹一样默认 code 面。
 * 「聊天」面仍可从场景 chips 手动选择，只作为显式选项存在。
 */
export function defaultToolSurfaceForPath(root: string | null): UiToolSurface {
  if (!root) return "auto";
  return "code";
}

/** First-run Workbench session: code 面（可读写文件）+ Auto 审批。 */
export function defaultWorkbenchSession(): Pick<WorkspaceSession, "mode" | "toolSurface"> {
  return { mode: "auto", toolSurface: "code" };
}

/** `recentWorkspaces` 的 Agent 视图切片：见 {@link isAgentVisibleSpacePath}。 */
export function agentVisibleWorkspaces(
  list: readonly RecentWorkspace[],
  companionSpaceRoot: string,
  currentRoot: string | null,
): RecentWorkspace[] {
  return list.filter((w) => isAgentVisibleSpacePath(w.path, companionSpaceRoot, currentRoot));
}

function trimRecentWorkspaces(list: RecentWorkspace[], max: number): RecentWorkspace[] {
  if (list.length <= max) return list;
  const workbench = list.find((r) => r.kind === "workbench") ?? null;
  const folders = list.filter((r) => r.kind !== "workbench");
  while ((workbench ? 1 : 0) + folders.length > max) {
    // The newest folder sits at the head (`addRecentWorkspace` prepends), so trim the
    // tail. Shifting the head would evict the entry the caller just added and leave
    // `currentWorkspace` pointing at a path that is no longer in the list, which
    // makes the sidebar fall back to Workbench on every "add workspace".
    folders.pop();
  }
  return workbench ? [workbench, ...folders] : folders;
}

export function removeRecentWorkspace(list: readonly RecentWorkspace[], path: string): RecentWorkspace[] {
  const target = list.find((r) => r.path === path);
  if (target && isWorkbenchWorkspace(target)) return [...list];
  return list.filter((r) => r.path !== path);
}

export function serializeAppState(state: AppPersistedState): string {
  return JSON.stringify(state, null, 2);
}

/** @deprecated Writes legacy combined blob; prefer `serializeAppState` + `serializeSettingsFile`. */
export function serializeState(state: PersistedState): string {
  return JSON.stringify(state, null, 2);
}

/** 模型 → 档位（budget tokens）映射；非正数、非有限值一并丢弃。 */
function normalizeEffortMap(raw: unknown): Record<string, number> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [id, budget] of Object.entries(raw as Record<string, unknown>)) {
    if (id === "" || typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) continue;
    out[id] = Math.round(budget);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stringArrayField(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return out.length > 0 ? out : undefined;
}

/** Skills / MCP / experts bound to a workspace session; empty arrays mean explicitly cleared. */
export function workspaceToolDefaults(session: WorkspaceSession | null | undefined): {
  skills: string[];
  connectors: string[];
  experts: string[];
} {
  return {
    skills: session?.defaultSkills ?? [],
    connectors: session?.defaultConnectors ?? [],
    experts: session?.defaultExperts ?? [],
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
      experts: Array.isArray(o.experts)
        ? o.experts.filter((n): n is string => typeof n === "string" && n.trim() !== "")
        : [],
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Composer chips for one sidebar task; falls back to workspace defaults when the task has no saved pick. */
export function composerToolSelection(
  session: WorkspaceSession | null | undefined,
  taskId: string | null,
  workspaceDefaults: { skills: string[]; connectors: string[]; experts: string[] },
): TaskToolSelection {
  if (taskId && session?.taskToolDefaults?.[taskId]) {
    return session.taskToolDefaults[taskId];
  }
  return {
    skills: [...workspaceDefaults.skills],
    connectors: [...workspaceDefaults.connectors],
    experts: [...workspaceDefaults.experts],
  };
}

/** Merge a partial tool pick for one task id into a workspace session record. */
export function patchTaskToolSelection(
  session: WorkspaceSession,
  taskId: string,
  patch: Partial<TaskToolSelection>,
  workspaceDefaults: { skills: string[]; connectors: string[]; experts: string[] },
): WorkspaceSession {
  const prev = session.taskToolDefaults?.[taskId];
  const base = prev ?? {
    skills: [...workspaceDefaults.skills],
    connectors: [...workspaceDefaults.connectors],
    experts: [...workspaceDefaults.experts],
  };
  const next: TaskToolSelection = {
    skills: patch.skills !== undefined ? [...patch.skills] : base.skills,
    connectors: patch.connectors !== undefined ? [...patch.connectors] : base.connectors,
    experts: patch.experts !== undefined ? [...patch.experts] : base.experts,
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

function normalizeTaskTitlesMap(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== "string" || k === "" || typeof v !== "string") continue;
    const t = v.trim();
    if (t !== "") out[k] = t;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function setTaskTitle(session: WorkspaceSession, taskId: string, title: string): WorkspaceSession {
  const trimmed = title.trim();
  const map = { ...(session.taskTitles ?? {}) };
  if (trimmed === "") delete map[taskId];
  else map[taskId] = trimmed;
  return { ...session, taskTitles: Object.keys(map).length > 0 ? map : undefined };
}

/** Drop renamed label when a sidebar task is dismissed. */
export function removeTaskTitle(session: WorkspaceSession, taskId: string): WorkspaceSession {
  if (!session.taskTitles?.[taskId]) return session;
  const map = { ...session.taskTitles };
  delete map[taskId];
  return { ...session, taskTitles: Object.keys(map).length > 0 ? map : undefined };
}

function normalizeTaskIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string" || v.trim() === "" || out.includes(v)) continue;
    out.push(v);
  }
  return out.length > 0 ? out : undefined;
}

/** Pin / unpin one sidebar task (session root run id) inside a workspace session. */
export function setTaskPinned(session: WorkspaceSession, taskId: string, pinned: boolean): WorkspaceSession {
  const list = session.pinnedTaskIds ?? [];
  if (pinned === list.includes(taskId)) return session;
  const next = pinned ? [...list, taskId] : list.filter((id) => id !== taskId);
  return { ...session, pinnedTaskIds: next.length > 0 ? next : undefined };
}

/** Drop a pin when a sidebar task is dismissed. */
export function removeTaskPinned(session: WorkspaceSession, taskId: string): WorkspaceSession {
  if (!session.pinnedTaskIds?.includes(taskId)) return session;
  const next = session.pinnedTaskIds.filter((id) => id !== taskId);
  return { ...session, pinnedTaskIds: next.length > 0 ? next : undefined };
}

/**
 * 归档 / 取消归档一个 sidebar 会话。归档同时取消置顶：两个列表互斥，
 * 否则「已归档」里还会顶着一个永远不会在列表里出现的置顶项。
 */
export function setTaskArchived(session: WorkspaceSession, taskId: string, archived: boolean): WorkspaceSession {
  const list = session.archivedTaskIds ?? [];
  if (archived === list.includes(taskId)) return session;
  const next = archived ? [...list, taskId] : list.filter((id) => id !== taskId);
  const withList: WorkspaceSession = { ...session, archivedTaskIds: next.length > 0 ? next : undefined };
  return archived ? removeTaskPinned(withList, taskId) : withList;
}

/** Drop an archive mark when a sidebar task is dismissed. */
export function removeTaskArchived(session: WorkspaceSession, taskId: string): WorkspaceSession {
  if (!session.archivedTaskIds?.includes(taskId)) return session;
  const next = session.archivedTaskIds.filter((id) => id !== taskId);
  return { ...session, archivedTaskIds: next.length > 0 ? next : undefined };
}
