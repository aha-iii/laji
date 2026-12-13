// Agent 侧的「工具选择桥」端点（技能 · MCP · 专家）。协议见
// `@laji/client-core/shared/tool-defaults-bridge`：两个文件、各写各的。
//
// 写：StateStore 一旦变更就把每个工作区的默认值 + 每个任务的选择整套发布到
//     `desktop-tool-defaults.json`。唯一挂点是 StateStore 的变更钩子，所以以后新增
//     IPC 也不必记得再补一次发布（之前 taskTitles 就是散在各个 handler 里的）。
// 读：`code-tool-defaults.json` 由 Laji Code 写；文件变化时按工作区合并回 StateStore。
//     冲突以本地为准 —— 只补 Agent 还没设过的槽位，避免把用户在 Agent 里的选择改掉，
//     也避免两个方向互相覆盖。
//
// 草稿（还没发过消息的新任务）：两端各自的草稿 id 都是本地生成的
// （Agent `sidebar-draft:<ts>`、Code `__draft__`），永远对不上，所以文档里统一成
// `DRAFT_TOOL_DEFAULTS_KEY`。反过来合回时写回本工作区**最新**的那个草稿槽位；
// 一个草稿槽位都没有（还没在本工作区点过「新任务」）时，退一步当成「新任务默认」——
// 否则 Code 里勾的东西会被默默丢掉，而那正是用户看得到的选择本身。

import * as fs from "node:fs";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { isSidebarDraftRunId, SIDEBAR_DRAFT_RUN_ID_PREFIX } from "@laji/client-core/shared/run-list";
import {
  codeToolDefaultsPath,
  composerStateFor,
  desktopToolDefaultsPath,
  DRAFT_TOOL_DEFAULTS_KEY,
  emptyToolDefaultsFile,
  readToolDefaultsFile,
  sessionPicksMap,
  toolDefaultsKey,
  toolDefaultsWorkspaceKey,
  writeToolDefaultsFile,
  type ComposerState,
  type ToolDefaultsFile,
  type ToolPicks,
} from "@laji/client-core/shared/tool-defaults-bridge";

import { workspaceToolDefaults, type WorkspaceSession } from "../shared/state";

export interface ToolDefaultsStore {
  readonly recentWorkspaces: readonly { path: string }[];
  session(workspace: string): WorkspaceSession | null;
  setSession(workspace: string, patch: Partial<WorkspaceSession>): void;
}

function hasPicks(picks: ToolPicks | undefined): picks is ToolPicks {
  return picks !== undefined && (picks.skills.length > 0 || picks.connectors.length > 0 || picks.experts.length > 0);
}

/**
 * 每个工作区上次发布出去的 composer 状态。
 *
 * 时间戳只在**值变了**的时候推高：否则 store 里任何一次无关变更（标题、窗口几何…）
 * 都会把时间戳刷新，读方每次都要跟着应用一遍。
 */
const composerCache = new Map<string, { values: string; updatedAtMs: number }>();

function composerValuesFromSession(session: WorkspaceSession | null): Omit<ComposerState, "updatedAtMs"> | null {
  if (session === null) return null;
  const state: Omit<ComposerState, "updatedAtMs"> = {};
  if (session.mode) state.mode = session.mode;
  if (session.toolSurface) state.toolSurface = session.toolSurface;
  if (session.sandboxScope) state.sandboxScope = session.sandboxScope;
  if (session.memoryPolicy) state.memoryPolicy = session.memoryPolicy;
  if (session.modelId) state.modelId = session.modelId;
  return Object.keys(state).length > 0 ? state : null;
}

/** store → 带 LWW 时间戳的输入框状态；值未变则沿用上次的时间戳。 */
function composerStateFromSession(session: WorkspaceSession | null, key: string): ComposerState | null {
  const values = composerValuesFromSession(session);
  if (values === null) return null;
  const serialized = JSON.stringify(values);
  const cached = composerCache.get(key);
  if (cached !== undefined && cached.values === serialized) return { ...values, updatedAtMs: cached.updatedAtMs };
  const updatedAtMs = Math.max(Date.now(), (cached?.updatedAtMs ?? 0) + 1);
  composerCache.set(key, { values: serialized, updatedAtMs });
  return { ...values, updatedAtMs };
}

/** composer 状态 → store patch（只盖传了的字段）。 */
export function sessionPatchFromComposerState(state: Omit<ComposerState, "updatedAtMs">): Partial<WorkspaceSession> {
  const patch: Partial<WorkspaceSession> = {};
  if (state.mode !== undefined) patch.mode = state.mode;
  if (state.toolSurface !== undefined) patch.toolSurface = state.toolSurface;
  if (state.sandboxScope !== undefined) patch.sandboxScope = state.sandboxScope;
  if (state.memoryPolicy !== undefined) patch.memoryPolicy = state.memoryPolicy;
  if (state.modelId !== undefined) patch.modelId = state.modelId;
  return patch;
}

/** 草稿 id 的时间戳后缀（`sidebar-draft:<ms>`）；无法解析时当 0。 */
function draftStamp(taskId: string): number {
  const raw = taskId.slice(SIDEBAR_DRAFT_RUN_ID_PREFIX.length);
  const ms = Number(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 该工作区「当前的」草稿槽位。可能同时存在「保留的草稿行」与「当前草稿」，
 * 取 id 时间戳最大的那个（`makeDraftId()` 就是 `${prefix}${Date.now()}`）。
 */
function latestDraftKey(taskIds: readonly string[]): string | null {
  let best: string | null = null;
  for (const id of taskIds) {
    if (!isSidebarDraftRunId(id)) continue;
    if (best === null || draftStamp(id) > draftStamp(best)) best = id;
  }
  return best;
}

/** 只有 Agent 已知的工作区才会出现（Code 独占的目录跳过）。 */
export function toolDefaultsFileFromStore(store: ToolDefaultsStore): ToolDefaultsFile {
  const doc = emptyToolDefaultsFile();
  for (const ws of store.recentWorkspaces) {
    const key = toolDefaultsWorkspaceKey(ws.path);
    const session = store.session(ws.path);
    const composer = composerStateFromSession(session, key);
    if (composer !== null) doc.byWorkspaceComposer[key] = composer;
    const defaults = workspaceToolDefaults(session);
    if (hasPicks(defaults)) doc.byWorkspace[key] = { ...defaults };
    const perTask: Record<string, ToolPicks> = {};
    let draftPicks: ToolPicks | null = null;
    let draftKey: string | null = null;
    for (const [taskId, picks] of Object.entries(session?.taskToolDefaults ?? {})) {
      if (!hasPicks(picks)) continue;
      if (isSidebarDraftRunId(taskId)) {
        // 本地草稿 id 跨进程没有意义：只把「最新的那个」发布成规范键。
        if (draftKey === null || draftStamp(taskId) > draftStamp(draftKey)) {
          draftKey = taskId;
          draftPicks = picks;
        }
        continue;
      }
      perTask[taskId] = { ...picks };
    }
    if (draftPicks !== null) perTask[DRAFT_TOOL_DEFAULTS_KEY] = { ...draftPicks };
    if (Object.keys(perTask).length > 0) doc.bySession[key] = perTask;
  }
  return doc;
}

/** 内容没变就不写盘（`setSession` 也用于标题/几何等无关变更）。 */
export function publishDesktopToolDefaults(
  store: ToolDefaultsStore,
  env: NodeJS.ProcessEnv = process.env,
): ToolDefaultsFile {
  const file = desktopToolDefaultsPath(env);
  const next = toolDefaultsFileFromStore(store);
  if (toolDefaultsKey(readToolDefaultsFile(file)) === toolDefaultsKey(next)) return next;
  return writeToolDefaultsFile(file, next);
}

/**
 * Code 的选择合回 Agent store：只填空槽位。返回是否真的动过 store
 * （调用方据此决定要不要提示 UI 刷新）。
 */
export function applyCodeToolDefaults(
  store: ToolDefaultsStore,
  doc: ToolDefaultsFile,
  log: Logger,
): boolean {
  let changed = false;
  for (const ws of store.recentWorkspaces) {
    const current = store.session(ws.path);
    const { defaults: incomingDefaults, sessions: incomingSessions } = sessionPicksMap(doc, ws.path);
    const incomingDraft = incomingSessions[DRAFT_TOOL_DEFAULTS_KEY];
    const taskEntries = Object.entries(incomingSessions).filter(([taskId]) => taskId !== DRAFT_TOOL_DEFAULTS_KEY);
    if (!hasPicks(incomingDefaults) && taskEntries.length === 0 && !hasPicks(incomingDraft)) continue;

    const defaults = workspaceToolDefaults(current);
    const defaultsEmpty = !hasPicks(defaults);
    if (defaultsEmpty && hasPicks(incomingDefaults)) {
      log.info(
        `code tool defaults: adopting skills=${incomingDefaults.skills.length} mcp=${incomingDefaults.connectors.length} experts=${incomingDefaults.experts.length} for ${ws.path}`,
      );
      store.setSession(ws.path, {
        defaultSkills: [...incomingDefaults.skills],
        defaultConnectors: [...incomingDefaults.connectors],
        defaultExperts: [...incomingDefaults.experts],
      });
      changed = true;
    }

    const merged: Record<string, ToolPicks> = { ...(store.session(ws.path)?.taskToolDefaults ?? {}) };
    let touched = false;
    if (hasPicks(incomingDraft)) {
      const target = latestDraftKey(Object.keys(merged));
      if (target !== null) {
        if (!hasPicks(merged[target])) {
          merged[target] = { ...incomingDraft };
          touched = true;
        }
      } else if (defaultsEmpty && !hasPicks(incomingDefaults)) {
        // 本工作区还没点过「新任务」，没有可写回的草稿槽位：当成「新任务默认」，
        // 否则 Code 里勾的选择会无声消失。
        log.info(`code tool defaults: no draft slot for ${ws.path}; adopting as new-task defaults`);
        store.setSession(ws.path, {
          defaultSkills: [...incomingDraft.skills],
          defaultConnectors: [...incomingDraft.connectors],
          defaultExperts: [...incomingDraft.experts],
        });
        changed = true;
      }
    }
    for (const [taskId, picks] of taskEntries) {
      if (hasPicks(merged[taskId]) || !hasPicks(picks)) continue;
      merged[taskId] = { ...picks };
      touched = true;
    }
    if (touched) {
      store.setSession(ws.path, { taskToolDefaults: merged as WorkspaceSession["taskToolDefaults"] });
      changed = true;
    }
  }
  return changed;
}

export interface RemoteComposerState {
  path: string;
  state: ComposerState;
}

function composerStateDiffers(session: WorkspaceSession | null, state: ComposerState): boolean {
  if (session === null) return true;
  if (state.mode !== undefined && session.mode !== state.mode) return true;
  if (state.toolSurface !== undefined && (session.toolSurface ?? null) !== state.toolSurface) return true;
  if (state.sandboxScope !== undefined && (session.sandboxScope ?? null) !== state.sandboxScope) return true;
  if (state.memoryPolicy !== undefined && (session.memoryPolicy ?? null) !== state.memoryPolicy) return true;
  if (state.modelId !== undefined && (session.modelId ?? null) !== state.modelId) return true;
  return false;
}

/**
 * Code 的输入框状态里，按 LWW 应该应用哪些（已过滤「本端更新」与「值本来相同」）。
 * 当前工作区由调用方走 controller（会发 frame，渲染器立即跟随），其余写 store。
 */
export function composerStatesToApply(store: ToolDefaultsStore, doc: ToolDefaultsFile): RemoteComposerState[] {
  const out: RemoteComposerState[] = [];
  for (const ws of store.recentWorkspaces) {
    const key = toolDefaultsWorkspaceKey(ws.path);
    const incoming = doc.byWorkspaceComposer[key];
    if (incoming === undefined) continue;
    const local = composerCache.get(key);
    if (local !== undefined && local.updatedAtMs >= incoming.updatedAtMs) continue;
    const session = store.session(ws.path);
    if (!composerStateDiffers(session, incoming)) {
      // 值一样：只把时间戳水线抬上去，下次不再重复比较。
      composerCache.set(key, { values: JSON.stringify(composerValuesFromSession(session)), updatedAtMs: incoming.updatedAtMs });
      continue;
    }
    out.push({ path: ws.path, state: incoming });
  }
  return out;
}

export interface CodeToolDefaultsWatch {
  dispose(): void;
}

/**
 * 监听 Code 发布的文件。轮询（`fs.watchFile`）而不是 `fs.watch`：文件在启动之后才出现
 * 时也必须生效，这与 `ui-prefs-sync` / `session-sync` 的选择一致。
 */
export function watchCodeToolDefaults(
  store: ToolDefaultsStore,
  log: Logger,
  env: NodeJS.ProcessEnv = process.env,
  onComposerState?: (states: RemoteComposerState[]) => void,
): CodeToolDefaultsWatch {
  const file = codeToolDefaultsPath(env);
  let lastKey: string | null = null;
  const apply = (): void => {
    let doc: ToolDefaultsFile;
    try {
      doc = readToolDefaultsFile(file);
    } catch (e) {
      log.warn(`code tool defaults read failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const key = toolDefaultsKey(doc);
    if (key === lastKey) return;
    lastKey = key;
    try {
      applyCodeToolDefaults(store, doc, log);
    } catch (e) {
      log.warn(`code tool defaults apply failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const states = composerStatesToApply(store, doc);
      if (states.length > 0) onComposerState?.(states);
    } catch (e) {
      log.warn(`code composer state apply failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  apply();
  fs.watchFile(file, { interval: 500 }, apply);
  return {
    dispose(): void {
      fs.unwatchFile(file, apply);
    },
  };
}
