// Agent ↔ Laji Code：输入框共享状态的本地文件桥。
//
// 两段内容、两条冲突规则：
//   · 工具选择（技能 · MCP · 专家）：配置语义 —— 「只填空槽位，本地为准」。
//   · 输入框状态（mode / 工具面 / 沙箱 / 记忆档位 / 模型）：实时 UI 语义 —— 谁最后改谁
//     生效（LWW，每个工作区一个 `updatedAtMs`）。两端写入方写的是**自己当前的完整状态**，
//     所以单时间戳就够；不需要逐字段时间戳。
//
// 为什么要有这座桥：两端的 user data dir 不是同一个（Agent `%APPDATA%\Laji Agent`，
// Code `%APPDATA%\.laji`），而且 Agent 的 StateStore 持有整份内存文档、按变更整体
// flush —— 让 Code 直接写它的 `User/settings.json` 会丢更新。所以按「单向所有权」
// 拆成两个文件，各写各的：
//
//   desktop-tool-defaults.json   Agent 写 → Code 读
//   code-tool-defaults.json      Code 写 → Agent 读
//
// 同一份 schema、同一个规范化（`workspaceKey`），与 `desktop-ui-prefs.json` /
// `desktop-task-titles.json` 是同一套范式。两边的写入方都必须整份覆盖自己那一份
// （不是 patch），否则读方会看到半份数据。
//
// 曾经不在这座桥里的：`toolSurface`（引擎工具面）。当时 Code 侧既不展示也不发
// `CreateRun.tool_surface`，同步过去只会是一个没人读的值。现在 Code 面板有了「新建会话」
// 的三个场景（文档问答 / 代码开发 / Plan）并会把 `tool_surface` 交给引擎，所以它也进桥，
// 与 Agent 首页的同一组 chip 保持一致。

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";
import { UI_MODES, UI_TOOL_SURFACES } from "./messages";
import type { UiMode, UiToolSurface } from "./model";
import { UI_MEMORY_POLICIES, UI_SANDBOX_SCOPES, type UiMemoryPolicy, type UiSandboxScope } from "./run-policy";

export const TOOL_DEFAULTS_VERSION = 1;

/** 草稿规范键定义在 `./run-list`（webview 也要用，不能带 `node:fs`）；这里重导出给宿主侧消费者。 */
export { DRAFT_TOOL_DEFAULTS_KEY } from "./run-list";

/** 一组工具选择；空数组 = 明确清空（不是「未设置」）。 */
export interface ToolPicks {
  skills: string[];
  connectors: string[];
  experts: string[];
}

export interface ToolDefaultsFile {
  version: 1;
  updatedAtMs: number;
  /** `workspaceKey(root)` → 新任务默认选择。 */
  byWorkspace: Record<string, ToolPicks>;
  /** `workspaceKey(root)` → task id（会话 root run id 或 draft id）→ 该任务的选择。 */
  bySession: Record<string, Record<string, ToolPicks>>;
  /** `workspaceKey(root)` → 输入框状态（mode / 工具面 / 沙箱 / 记忆档位 / 模型），按 `updatedAtMs` LWW。 */
  byWorkspaceComposer: Record<string, ComposerState>;
}

/** 输入框当前状态。缺字段 = 没同步过，采用本端值。 */
export interface ComposerState {
  mode?: UiMode;
  /** 引擎工具面（文档问答 = `chat`；代码开发 = `code`；Plan 场景 = `auto`）。 */
  toolSurface?: UiToolSurface;
  sandboxScope?: UiSandboxScope;
  memoryPolicy?: UiMemoryPolicy;
  modelId?: string;
  /** 同机 `Date.now()`：谁新谁生效。 */
  updatedAtMs: number;
}

export const EMPTY_TOOL_PICKS: ToolPicks = { skills: [], connectors: [], experts: [] };

export function emptyToolDefaultsFile(): ToolDefaultsFile {
  return { version: TOOL_DEFAULTS_VERSION, updatedAtMs: 0, byWorkspace: {}, bySession: {}, byWorkspaceComposer: {} };
}

/** Agent 发布的文件（Agent 写、Code 读）。 */
export function desktopToolDefaultsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-tool-defaults.json");
}

/** Code 发布的文件（Code 写、Agent 读）。 */
export function codeToolDefaultsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "code-tool-defaults.json");
}

/**
 * 文档内的键：小写 + 正斜杠 + 去尾斜杠。
 *
 * 两端各自的工作区规范化本就不一致（Code 的 store 键全是小写，Agent 只小写盘符），直接
 * 用各自的键会让同一目录写成两条。这份文档只是同机缓存，所以统一折大小写；代价是 Linux
 * 上仅大小写不同的两个目录会被并成一条（可接受，Android/Windows 语义下本就同一个目录）。
 */
export function toolDefaultsWorkspaceKey(workspaceRoot: string): string {
  return workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

/** 未知 / 错类型的字段一律丢掉，不让半个坏字段清掉另一端的选择。 */
export function parseToolPicks(raw: unknown): ToolPicks {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ...EMPTY_TOOL_PICKS };
  const o = raw as Record<string, unknown>;
  return { skills: stringList(o.skills), connectors: stringList(o.connectors), experts: stringList(o.experts) };
}

function parsePicksMap(raw: unknown): Record<string, ToolPicks> {
  const out: Record<string, ToolPicks> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.trim() === "") continue;
    const picks = parseToolPicks(value);
    if (picks.skills.length === 0 && picks.connectors.length === 0 && picks.experts.length === 0) continue;
    out[toolDefaultsWorkspaceKey(key)] = picks;
  }
  return out;
}

function parseSessionMap(raw: unknown): Record<string, Record<string, ToolPicks>> {
  const out: Record<string, Record<string, ToolPicks>> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [root, sessions] of Object.entries(raw as Record<string, unknown>)) {
    if (root.trim() === "" || sessions === null || typeof sessions !== "object" || Array.isArray(sessions)) continue;
    const perTask: Record<string, ToolPicks> = {};
    for (const [taskId, value] of Object.entries(sessions as Record<string, unknown>)) {
      if (taskId.trim() === "") continue;
      const picks = parseToolPicks(value);
      if (picks.skills.length === 0 && picks.connectors.length === 0 && picks.experts.length === 0) continue;
      perTask[taskId] = picks;
    }
    if (Object.keys(perTask).length > 0) out[toolDefaultsWorkspaceKey(root)] = perTask;
  }
  return out;
}

function parseComposerState(raw: unknown): ComposerState | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const updatedAtMs = typeof o.updatedAtMs === "number" && Number.isFinite(o.updatedAtMs) ? o.updatedAtMs : 0;
  const mode = oneOf(o.mode, UI_MODES);
  const toolSurface = oneOf(o.toolSurface, UI_TOOL_SURFACES);
  const sandboxScope = oneOf(o.sandboxScope, UI_SANDBOX_SCOPES);
  const memoryPolicy = oneOf(o.memoryPolicy, UI_MEMORY_POLICIES);
  const modelId = typeof o.modelId === "string" && o.modelId.trim() !== "" ? o.modelId : undefined;
  if (
    mode === undefined &&
    toolSurface === undefined &&
    sandboxScope === undefined &&
    memoryPolicy === undefined &&
    modelId === undefined
  ) {
    return null;
  }
  return { mode, toolSurface, sandboxScope, memoryPolicy, modelId, updatedAtMs };
}

/** 错枚举值的字段被丢，不会把一个非法 mode 带进另一端。 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function parseComposerStateMap(raw: unknown): Record<string, ComposerState> {
  const out: Record<string, ComposerState> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [root, value] of Object.entries(raw as Record<string, unknown>)) {
    if (root.trim() === "") continue;
    const state = parseComposerState(value);
    if (state !== null) out[toolDefaultsWorkspaceKey(root)] = state;
  }
  return out;
}

/**
 * 输入框状态的 LWW 取舍：`incoming` 更新就用它，否则保留 `current`。
 * 两端写入的都是自己当前的完整状态，所以一个工作区一个时间戳就够。
 */
export function newerComposerState(current: ComposerState | undefined, incoming: ComposerState): ComposerState {
  if (current === undefined) return incoming;
  return incoming.updatedAtMs > current.updatedAtMs ? incoming : current;
}

export function parseToolDefaultsFile(raw: string): ToolDefaultsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyToolDefaultsFile();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return emptyToolDefaultsFile();
  const o = parsed as Record<string, unknown>;
  if (o.version !== TOOL_DEFAULTS_VERSION) return emptyToolDefaultsFile();
  return {
    version: TOOL_DEFAULTS_VERSION,
    updatedAtMs: typeof o.updatedAtMs === "number" && Number.isFinite(o.updatedAtMs) ? o.updatedAtMs : 0,
    byWorkspace: parsePicksMap(o.byWorkspace),
    bySession: parseSessionMap(o.bySession),
    byWorkspaceComposer: parseComposerStateMap(o.byWorkspaceComposer),
  };
}

/** 文件不存在（或不可读）时返回空文档，绝不抛：这是可选的跨进程提示。 */
export function readToolDefaultsFile(file: string): ToolDefaultsFile {
  try {
    return parseToolDefaultsFile(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyToolDefaultsFile();
    throw e;
  }
}

/** 规范化 + 盖时间戳 + 原子替换；返回真正落盘的内容。 */
export function writeToolDefaultsFile(file: string, doc: ToolDefaultsFile): ToolDefaultsFile {
  const payload: ToolDefaultsFile = {
    version: TOOL_DEFAULTS_VERSION,
    updatedAtMs: Date.now(),
    byWorkspace: parsePicksMap(doc.byWorkspace),
    bySession: parseSessionMap(doc.bySession),
    byWorkspaceComposer: parseComposerStateMap(doc.byWorkspaceComposer),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

/** 变更检测用的稳定串：`fs.watchFile` 是轮询，同内容也会反复触发。 */
export function toolDefaultsKey(doc: ToolDefaultsFile): string {
  return JSON.stringify([doc.version, doc.byWorkspace, doc.bySession, doc.byWorkspaceComposer]);
}

/** 某工作区的输入框状态；没同步过返回 null。 */
export function composerStateFor(doc: ToolDefaultsFile, workspaceRoot: string): ComposerState | null {
  return doc.byWorkspaceComposer[toolDefaultsWorkspaceKey(workspaceRoot)] ?? null;
}

/**
 * 某工作区的新任务默认选择；没有记录时返回空 picks。
 * 键经 `toolDefaultsWorkspaceKey` 归一，所以写入方用什么大小写都能命中。
 */
export function picksForWorkspace(doc: ToolDefaultsFile, workspaceRoot: string): ToolPicks {
  return sessionPicksMap(doc, workspaceRoot).defaults;
}

/** 某个任务的选择；该任务没有独立记录时返回 null（调用方回落到工作区默认）。 */
export function picksForSession(doc: ToolDefaultsFile, workspaceRoot: string, taskId: string): ToolPicks | null {
  return sessionPicksMap(doc, workspaceRoot).sessions[taskId] ?? null;
}

/** 某工作区的全部记录：默认值 + 每个任务的覆盖。 */
export function sessionPicksMap(
  doc: ToolDefaultsFile,
  workspaceRoot: string,
): { defaults: ToolPicks; sessions: Record<string, ToolPicks> } {
  const sessions: Record<string, ToolPicks> = {};
  const key = toolDefaultsWorkspaceKey(workspaceRoot);
  const byTask = doc.bySession[key];
  if (byTask !== undefined) {
    for (const [taskId, picks] of Object.entries(byTask)) sessions[taskId] = { ...picks };
  }
  const defaults = doc.byWorkspace[key];
  return {
    defaults: defaults === undefined ? { ...EMPTY_TOOL_PICKS } : { ...defaults },
    sessions,
  };
}
