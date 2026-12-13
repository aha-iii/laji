// Read / write the Agent ⇄ Laji Code tool-pick bridge, plus the legacy
// `%APPDATA%\Laji\state.json` (old Laji Desktop app) as a read fallback.
//
// The Agent keeps its sessions in its own user data dir (`%APPDATA%\Laji Agent\User\
// settings.json`) and owns that file, so the picks travel through
// `{dataRoot}/desktop-tool-defaults.json` (Agent writes) and
// `{dataRoot}/code-tool-defaults.json` (this extension writes). Protocol and schema:
// `@laji/client-core/shared/tool-defaults-bridge`.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  codeToolDefaultsPath,
  composerStateFor,
  desktopToolDefaultsPath,
  readToolDefaultsFile,
  sessionPicksMap,
  toolDefaultsWorkspaceKey,
  writeToolDefaultsFile,
  type ComposerState,
  type ToolPicks,
} from "@laji/client-core/shared/tool-defaults-bridge";

import {
  emptyToolSelection,
  patchSessionToolSelection,
  patchWorkspaceToolDefaults,
  sessionStoreKey,
  type TaskToolSelection,
  type ToolSelectionStore,
} from "./toolSelection";

interface DesktopWorkspaceSession {
  defaultSkills?: string[];
  defaultConnectors?: string[];
  defaultExperts?: string[];
  taskToolDefaults?: Record<string, TaskToolSelection>;
}

interface DesktopStateDoc {
  sessions?: Record<string, DesktopWorkspaceSession>;
}

export interface DesktopWorkspaceTools {
  defaultSkills: string[];
  defaultConnectors: string[];
  defaultExperts: string[];
  taskToolDefaults: Record<string, TaskToolSelection>;
}

function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

function normalizeTaskToolSelection(raw: unknown): TaskToolSelection {
  if (!raw || typeof raw !== "object") return emptyToolSelection();
  const o = raw as Record<string, unknown>;
  return { skills: stringList(o.skills), connectors: stringList(o.connectors), experts: stringList(o.experts) };
}

/** Lowercase forward-slash path for workspace key comparison. */
export function normalizeWorkspacePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function desktopStatePaths(): string[] {
  const out: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim();
    if (appData) out.push(path.join(appData, "Laji", "state.json"));
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    out.push(path.join(xdg, "Laji", "state.json"));
  }
  out.push(path.join(os.homedir(), ".config", "Laji", "state.json"));
  return [...new Set(out)];
}

function readDesktopStateFile(): DesktopStateDoc | null {
  for (const file of desktopStatePaths()) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!raw || typeof raw !== "object") continue;
      return raw as DesktopStateDoc;
    } catch {
      continue;
    }
  }
  return null;
}

function writeDesktopStateFile(mutator: (doc: DesktopStateDoc) => void): boolean {
  for (const file of desktopStatePaths()) {
    try {
      const doc = fs.existsSync(file)
        ? ((JSON.parse(fs.readFileSync(file, "utf8")) as DesktopStateDoc) ?? {})
        : ({} as DesktopStateDoc);
      mutator(doc);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** Resolve the desktop session map key for a VS Code workspace folder path. */
export function findDesktopSessionKey(sessions: Record<string, DesktopWorkspaceSession>, workspaceRoot: string): string | null {
  const target = normalizeWorkspacePath(workspaceRoot);
  for (const key of Object.keys(sessions)) {
    if (normalizeWorkspacePath(key) === target) return key;
  }
  const base = path.basename(workspaceRoot).toLowerCase();
  if (base === "") return null;
  const suffixMatches = Object.keys(sessions).filter((k) => {
    const norm = normalizeWorkspacePath(k);
    return norm.endsWith(`/${base}`) || path.basename(k).toLowerCase() === base;
  });
  return suffixMatches.length === 1 ? suffixMatches[0]! : null;
}

/** Load workspace-bound skills / MCP / expert picks for the Agent window. */
export function readDesktopWorkspaceTools(workspaceRoot: string | null): DesktopWorkspaceTools | null {
  if (!workspaceRoot) return null;
  return bridgedWorkspaceTools(workspaceRoot) ?? legacyWorkspaceTools(workspaceRoot);
}

/** Agent → Code bridge file; null when it carries nothing for this workspace. */
function bridgedWorkspaceTools(workspaceRoot: string): DesktopWorkspaceTools | null {
  let file: ReturnType<typeof readToolDefaultsFile>;
  try {
    file = readToolDefaultsFile(desktopToolDefaultsPath());
  } catch {
    return null;
  }
  const hasWorkspace = file.byWorkspace[toolDefaultsWorkspaceKey(workspaceRoot)] !== undefined;
  const { defaults, sessions } = sessionPicksMap(file, workspaceRoot);
  if (!hasWorkspace && Object.keys(sessions).length === 0) return null;
  const taskToolDefaults: Record<string, TaskToolSelection> = {};
  for (const [taskId, picks] of Object.entries(sessions)) taskToolDefaults[taskId] = { ...picks };
  return {
    defaultSkills: defaults.skills,
    defaultConnectors: defaults.connectors,
    defaultExperts: defaults.experts,
    taskToolDefaults,
  };
}

/** Legacy Laji Desktop `state.json` (kept read-only for installs predating the Agent). */
function legacyWorkspaceTools(workspaceRoot: string): DesktopWorkspaceTools | null {
  const doc = readDesktopStateFile();
  const sessions = doc?.sessions;
  if (!sessions) return null;
  const key = findDesktopSessionKey(sessions, workspaceRoot);
  if (!key) return null;
  const session = sessions[key];
  if (!session) return null;
  const taskToolDefaults: Record<string, TaskToolSelection> = {};
  if (session.taskToolDefaults && typeof session.taskToolDefaults === "object") {
    for (const [taskId, raw] of Object.entries(session.taskToolDefaults)) {
      if (typeof taskId !== "string" || taskId.trim() === "") continue;
      taskToolDefaults[taskId] = normalizeTaskToolSelection(raw);
    }
  }
  return {
    defaultSkills: stringList(session.defaultSkills),
    defaultConnectors: stringList(session.defaultConnectors),
    defaultExperts: stringList(session.defaultExperts),
    taskToolDefaults,
  };
}

function hasPicks(picks: ToolPicks | undefined): boolean {
  return picks !== undefined && (picks.skills.length > 0 || picks.connectors.length > 0 || picks.experts.length > 0);
}

/**
 * Publish this window's composer state (mode / tool surface / sandbox / memory / model) for the Agent.
 *
 * 与工具选择不同，这是「当前显示什么」的实时状态，所以用 LWW：只在自己的值变了的时候
 * 才推高时间戳，值没变的重复发布不动时间戳，Agent 那边就不会反复应用。
 */
const composerStamps = new Map<string, { values: string; updatedAtMs: number }>();

export function publishCodeComposerState(
  workspaceRoot: string | null,
  state: Omit<ComposerState, "updatedAtMs">,
): void {
  if (!workspaceRoot) return;
  const values: Omit<ComposerState, "updatedAtMs"> = {};
  if (state.mode !== undefined) values.mode = state.mode;
  if (state.toolSurface !== undefined) values.toolSurface = state.toolSurface;
  if (state.sandboxScope !== undefined) values.sandboxScope = state.sandboxScope;
  if (state.memoryPolicy !== undefined) values.memoryPolicy = state.memoryPolicy;
  if (state.modelId !== undefined) values.modelId = state.modelId;
  if (Object.keys(values).length === 0) return;
  const key = toolDefaultsWorkspaceKey(workspaceRoot);
  const serialized = JSON.stringify(values);
  const cached = composerStamps.get(key);
  const updatedAtMs = cached?.values === serialized
    ? cached.updatedAtMs
    : Math.max(Date.now(), (cached?.updatedAtMs ?? 0) + 1);
  composerStamps.set(key, { values: serialized, updatedAtMs });
  try {
    const file = codeToolDefaultsPath();
    const current = readToolDefaultsFile(file);
    if (JSON.stringify(current.byWorkspaceComposer[key]) === JSON.stringify({ ...values, updatedAtMs })) return;
    writeToolDefaultsFile(file, {
      ...current,
      byWorkspaceComposer: { ...current.byWorkspaceComposer, [key]: { ...values, updatedAtMs } },
    });
  } catch {
    // 跨进程提示，写失败不影响本机使用。
  }
}

/** Agent 发布的输入框状态（本工作区）；没发布过返回 null。 */
export function readBridgedComposerState(workspaceRoot: string | null): ComposerState | null {
  if (!workspaceRoot) return null;
  try {
    return composerStateFor(readToolDefaultsFile(desktopToolDefaultsPath()), workspaceRoot);
  } catch {
    return null;
  }
}

/**
 * Publish this extension's whole tool store to `code-tool-defaults.json` so the Agent
 * window shows the same picks. Whole-document writes only: the Agent applies the file
 * per workspace and has no way to merge a partial one.
 */
export function publishCodeToolDefaults(store: ToolSelectionStore): void {
  try {
    const file = codeToolDefaultsPath();
    // 从磁盘上的现有文档出发：这个文件里还有 `byWorkspaceComposer`（同一个文件的另一段），
    // 从空文档重建会把那段抹掉，两边就会互相抵消。
    const current = readToolDefaultsFile(file);
    const doc = { ...current, byWorkspace: {}, bySession: {} } as typeof current;
    for (const [wsKey, picks] of Object.entries(store.workspace)) {
      if (!hasPicks(picks)) continue;
      doc.byWorkspace[wsKey] = { ...picks };
    }
    for (const [mapKey, picks] of Object.entries(store.sessions)) {
      if (!hasPicks(picks)) continue;
      const sep = mapKey.lastIndexOf("#");
      if (sep <= 0) continue;
      const wsKey = mapKey.slice(0, sep);
      const taskId = mapKey.slice(sep + 1);
      if (taskId === "") continue;
      doc.bySession[wsKey] = { ...(doc.bySession[wsKey] ?? {}), [taskId]: { ...picks } };
    }
    writeToolDefaultsFile(file, doc);
  } catch {
    // Cross-process hint only: a write failure must not break local tool picks.
  }
}

/** Fill VS Code memento gaps from desktop state without overwriting explicit extension picks. */
export function mergeDesktopToolStore(store: ToolSelectionStore, workspaceRoot: string): ToolSelectionStore {
  const desktop = readDesktopWorkspaceTools(workspaceRoot);
  if (!desktop) return store;

  let next = store;
  const wsKey = normalizeWorkspacePath(workspaceRoot);
  const workspaceDefaults = next.workspace[wsKey] ?? emptyToolSelection();
  const extWorkspaceEmpty =
    !(wsKey in next.workspace) ||
    (workspaceDefaults.skills.length === 0 &&
      workspaceDefaults.connectors.length === 0 &&
      workspaceDefaults.experts.length === 0);

  if (
    extWorkspaceEmpty &&
    (desktop.defaultSkills.length > 0 || desktop.defaultConnectors.length > 0 || desktop.defaultExperts.length > 0)
  ) {
    next = patchWorkspaceToolDefaults(next, workspaceRoot, {
      skills: desktop.defaultSkills,
      connectors: desktop.defaultConnectors,
      experts: desktop.defaultExperts,
    });
  }

  const wsAfter = next.workspace[wsKey] ?? workspaceDefaults;
  for (const [taskId, sel] of Object.entries(desktop.taskToolDefaults)) {
    const mapKey = sessionStoreKey(workspaceRoot, taskId);
    const existing = next.sessions[mapKey];
    const extSessionEmpty =
      !existing || (existing.skills.length === 0 && existing.connectors.length === 0 && existing.experts.length === 0);
    if (!extSessionEmpty) continue;
    if (sel.skills.length === 0 && sel.connectors.length === 0 && sel.experts.length === 0) continue;
    next = patchSessionToolSelection(next, workspaceRoot, taskId, sel, wsAfter);
  }
  return next;
}

export function writeDesktopWorkspaceToolDefaults(
  workspaceRoot: string,
  patch: Partial<TaskToolSelection>,
): void {
  writeDesktopStateFile((doc) => {
    const sessions = (doc.sessions ??= {});
    const key = findDesktopSessionKey(sessions, workspaceRoot) ?? workspaceRoot;
    const current = sessions[key] ?? {};
    const next: DesktopWorkspaceSession = { ...current };
    if (patch.skills !== undefined) next.defaultSkills = [...patch.skills];
    if (patch.connectors !== undefined) next.defaultConnectors = [...patch.connectors];
    if (patch.experts !== undefined) next.defaultExperts = [...patch.experts];
    sessions[key] = next;
  });
}

export function writeDesktopSessionToolSelection(
  workspaceRoot: string,
  sessionRootRunId: string,
  patch: Partial<TaskToolSelection>,
): void {
  writeDesktopStateFile((doc) => {
    const sessions = (doc.sessions ??= {});
    const key = findDesktopSessionKey(sessions, workspaceRoot) ?? workspaceRoot;
    const current = sessions[key] ?? {};
    const map = { ...(current.taskToolDefaults ?? {}) };
    const prev = map[sessionRootRunId] ?? emptyToolSelection();
    map[sessionRootRunId] = {
      skills: patch.skills !== undefined ? [...patch.skills] : prev.skills,
      connectors: patch.connectors !== undefined ? [...patch.connectors] : prev.connectors,
      experts: patch.experts !== undefined ? [...patch.experts] : prev.experts,
    };
    sessions[key] = { ...current, taskToolDefaults: map };
  });
}
