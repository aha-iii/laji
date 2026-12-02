// Shared desktop ↔ laji-vscode chat-preference bridge. Laji Agent writes
// `{dataRoot}/desktop-ui-prefs.json`; the VS Code extension reads it on activate
// and when the file updates, so both chat surfaces read the same switches.
//
// Why a file and not VS Code configuration: the switches (`showMemoryRows`,
// `showCompactRows`, the composer policies…) are edited in the Agent window, and
// Code's user data dir (`%APPDATA%\.laji`) is not the Agent's (`%APPDATA%\Laji
// Agent`), so there is nothing to read from `getConfiguration()`.

import * as fs from "node:fs";
import * as path from "node:path";

import { lajiDataRoot } from "./desktop-theme-sync";

export type ConversationUsageSummaryPref = "auto" | "always" | "never";
export type ConversationRenderModePref = "full" | "window" | "fold";
export type DesktopComposerBusyPolicy = "queue" | "parallel";
export type DesktopComposerQueuedSendPolicy = "interrupt" | "wait";
export type DesktopParallelQueueMode = "client-queue" | "daemon-held";

/**
 * Subset of the Agent `DesktopSettings` that the shared chat UI reads.
 * Every key is optional: a missing key keeps the component default, which is how
 * an older Agent build stays compatible with a newer Code.
 */
export interface DesktopUiPrefs {
  showMemoryRows?: boolean;
  showCompactRows?: boolean;
  /** 输入框上方的运行状态条（spinner · 当前动作 · 俏皮话 · ◇消耗/时长）；false = 隐藏。 */
  showRunStatusBar?: boolean;
  conversationUsageSummary?: ConversationUsageSummaryPref;
  /** 时间线渲染档：远端已结束轮次的处理方式（桌面「对话」设置）。 */
  conversationRenderMode?: ConversationRenderModePref;
  conversationLazyHistory?: boolean;
  /** 打开会话时立即加载的已结束轮数；仅桌面端用它决定时间线先读哪几轮。 */
  conversationImmediateTurns?: number;
  /** 默认收起过程（只显示结论，过程留一行可点开）；缺省 = 不收起。 */
  processDefaultCollapsed?: boolean;
  /** 最近这几轮保持展开；0 = 全部收起。 */
  processKeepRecentTurns?: number;
  showTurnNav?: boolean;
  composerEnterWithCtrl?: boolean;
  composerBusyPolicy?: DesktopComposerBusyPolicy;
  composerQueuedSendPolicy?: DesktopComposerQueuedSendPolicy;
  parallelQueueMode?: DesktopParallelQueueMode;
  planApproveAutoExecute?: boolean;
}

const USAGE_SUMMARY: readonly ConversationUsageSummaryPref[] = ["auto", "always", "never"];
const RENDER_MODE: readonly ConversationRenderModePref[] = ["full", "window", "fold"];
const BUSY_POLICY: readonly DesktopComposerBusyPolicy[] = ["queue", "parallel"];
const QUEUED_SEND_POLICY: readonly DesktopComposerQueuedSendPolicy[] = ["interrupt", "wait"];
const PARALLEL_QUEUE_MODE: readonly DesktopParallelQueueMode[] = ["client-queue", "daemon-held"];

export function desktopUiPrefsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(lajiDataRoot(env), "desktop-ui-prefs.json");
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.round(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

/** Unknown / mistyped keys are dropped rather than defaulted, so a bad field cannot flip a switch. */
export function parseDesktopUiPrefs(raw: string): DesktopUiPrefs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const o = parsed as Record<string, unknown>;
  return {
    showMemoryRows: bool(o.showMemoryRows),
    showCompactRows: bool(o.showCompactRows),
    showRunStatusBar: bool(o.showRunStatusBar),
    conversationUsageSummary: oneOf(o.conversationUsageSummary, USAGE_SUMMARY),
    conversationRenderMode: oneOf(o.conversationRenderMode, RENDER_MODE),
    conversationLazyHistory: bool(o.conversationLazyHistory),
    conversationImmediateTurns: positiveInt(o.conversationImmediateTurns),
    processDefaultCollapsed: bool(o.processDefaultCollapsed),
    processKeepRecentTurns: nonNegativeInt(o.processKeepRecentTurns),
    showTurnNav: bool(o.showTurnNav),
    composerEnterWithCtrl: bool(o.composerEnterWithCtrl),
    composerBusyPolicy: oneOf(o.composerBusyPolicy, BUSY_POLICY),
    composerQueuedSendPolicy: oneOf(o.composerQueuedSendPolicy, QUEUED_SEND_POLICY),
    parallelQueueMode: oneOf(o.parallelQueueMode, PARALLEL_QUEUE_MODE),
    planApproveAutoExecute: bool(o.planApproveAutoExecute),
  };
}

/** `{}` when the Agent has never published (or the file is unreadable), never a throw. */
export function readDesktopUiPrefs(env: NodeJS.ProcessEnv = process.env): DesktopUiPrefs {
  try {
    return parseDesktopUiPrefs(fs.readFileSync(desktopUiPrefsPath(env), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

export function writeDesktopUiPrefs(
  prefs: DesktopUiPrefs,
  env: NodeJS.ProcessEnv = process.env,
): DesktopUiPrefs {
  const file = desktopUiPrefsPath(env);
  const payload: DesktopUiPrefs = parseDesktopUiPrefs(JSON.stringify(prefs));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

/** Stable string for change detection (`fs.watchFile` fires per poll, not per change). */
export function desktopUiPrefsKey(prefs: DesktopUiPrefs): string {
  return JSON.stringify([
    prefs.showMemoryRows,
    prefs.showCompactRows,
    prefs.showRunStatusBar,
    prefs.conversationUsageSummary,
    prefs.conversationRenderMode,
    prefs.conversationLazyHistory,
    prefs.conversationImmediateTurns,
    prefs.processDefaultCollapsed,
    prefs.processKeepRecentTurns,
    prefs.showTurnNav,
    prefs.composerEnterWithCtrl,
    prefs.composerBusyPolicy,
    prefs.composerQueuedSendPolicy,
    prefs.planApproveAutoExecute,
  ]);
}
