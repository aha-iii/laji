// Workspace + per-session composer tool picks (skills / MCP connectors / experts) for the VS Code webview.

import { DRAFT_TOOL_DEFAULTS_KEY } from "@laji/client-core/shared/tool-defaults-bridge";

export interface TaskToolSelection {
  skills: string[];
  connectors: string[];
  /** Selected expert ids; empty = this session injects no expert persona. */
  experts: string[];
}

export interface ToolSelectionStore {
  workspace: Record<string, TaskToolSelection>;
  sessions: Record<string, TaskToolSelection>;
}

/**
 * 与桥里的规范草稿键同值，两端才指向同一个「新任务」。
 * 定义在 `@laji/client-core/shared/tool-defaults-bridge`，不要在这里另写一份。
 */
export const DRAFT_SESSION_KEY = DRAFT_TOOL_DEFAULTS_KEY;

export function sessionStoreKey(workspaceRoot: string, sessionKey: string): string {
  return `${workspaceRoot.replace(/\\/g, "/").toLowerCase()}#${sessionKey}`;
}

export function emptyToolSelection(): TaskToolSelection {
  return { skills: [], connectors: [], experts: [] };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === "string" && n.trim() !== "") : [];
}

export function normalizeToolSelection(raw: unknown): TaskToolSelection {
  if (!raw || typeof raw !== "object") return emptyToolSelection();
  const o = raw as Record<string, unknown>;
  return { skills: stringList(o.skills), connectors: stringList(o.connectors), experts: stringList(o.experts) };
}

export function readToolSelectionStore(raw: unknown): ToolSelectionStore {
  if (!raw || typeof raw !== "object") {
    return { workspace: {}, sessions: {} };
  }
  const doc = raw as Record<string, unknown>;
  const workspace: Record<string, TaskToolSelection> = {};
  const sessions: Record<string, TaskToolSelection> = {};
  if (doc.workspace && typeof doc.workspace === "object") {
    for (const [k, v] of Object.entries(doc.workspace as Record<string, unknown>)) {
      workspace[k] = normalizeToolSelection(v);
    }
  }
  if (doc.sessions && typeof doc.sessions === "object") {
    for (const [k, v] of Object.entries(doc.sessions as Record<string, unknown>)) {
      sessions[k] = normalizeToolSelection(v);
    }
  }
  return { workspace, sessions };
}

export function composerToolSelection(
  store: ToolSelectionStore,
  workspaceRoot: string | null,
  sessionKey: string | null,
): TaskToolSelection {
  const wsKey = workspaceRoot?.replace(/\\/g, "/").toLowerCase() ?? "";
  const workspaceDefaults = wsKey ? (store.workspace[wsKey] ?? emptyToolSelection()) : emptyToolSelection();
  const fallback = (): TaskToolSelection => ({
    skills: [...workspaceDefaults.skills],
    connectors: [...workspaceDefaults.connectors],
    experts: [...workspaceDefaults.experts],
  });
  if (!workspaceRoot || !sessionKey) return fallback();
  const sess = store.sessions[sessionStoreKey(workspaceRoot, sessionKey)];
  if (!sess) return fallback();
  return { skills: [...sess.skills], connectors: [...sess.connectors], experts: [...sess.experts] };
}

export function patchWorkspaceToolDefaults(
  store: ToolSelectionStore,
  workspaceRoot: string,
  patch: Partial<TaskToolSelection>,
): ToolSelectionStore {
  const key = workspaceRoot.replace(/\\/g, "/").toLowerCase();
  const prev = store.workspace[key] ?? emptyToolSelection();
  return {
    ...store,
    workspace: {
      ...store.workspace,
      [key]: {
        skills: patch.skills !== undefined ? [...patch.skills] : prev.skills,
        connectors: patch.connectors !== undefined ? [...patch.connectors] : prev.connectors,
        experts: patch.experts !== undefined ? [...patch.experts] : prev.experts,
      },
    },
  };
}

export function patchSessionToolSelection(
  store: ToolSelectionStore,
  workspaceRoot: string,
  sessionKey: string,
  patch: Partial<TaskToolSelection>,
  workspaceDefaults: TaskToolSelection,
): ToolSelectionStore {
  const mapKey = sessionStoreKey(workspaceRoot, sessionKey);
  const prev = store.sessions[mapKey] ?? {
    skills: [...workspaceDefaults.skills],
    connectors: [...workspaceDefaults.connectors],
    experts: [...workspaceDefaults.experts],
  };
  return {
    ...store,
    sessions: {
      ...store.sessions,
      [mapKey]: {
        skills: patch.skills !== undefined ? [...patch.skills] : prev.skills,
        connectors: patch.connectors !== undefined ? [...patch.connectors] : prev.connectors,
        experts: patch.experts !== undefined ? [...patch.experts] : prev.experts,
      },
    },
  };
}

export function migrateSessionToolSelection(
  store: ToolSelectionStore,
  workspaceRoot: string,
  fromKey: string,
  toKey: string,
): ToolSelectionStore {
  const fromMapKey = sessionStoreKey(workspaceRoot, fromKey);
  const toMapKey = sessionStoreKey(workspaceRoot, toKey);
  const from = store.sessions[fromMapKey];
  if (!from || store.sessions[toMapKey]) return store;
  const sessions = { ...store.sessions, [toMapKey]: from };
  delete sessions[fromMapKey];
  return { ...store, sessions };
}
