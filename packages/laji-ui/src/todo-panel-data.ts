import type { TodoEntry } from "@laji/client-core/shared/events";
import type { RunItem, ToolItem } from "@laji/client-core/shared/model";

/**
 * 计划构建把卡片挂在 PlanCard 之后，此时才抑制流内的锚点。
 * 判据必须落到**本流片段真的会渲染 PlanCard**，否则卡片被抑制又没人渲染 —— 整个 run 没有待办卡片。
 */
export function shouldSuppressTodoPanelAnchor(
  planTodos: readonly TodoEntry[] | undefined,
  items: readonly RunItem[] | undefined,
): boolean {
  if (!planTodos || planTodos.length === 0) return false;
  return (items ?? []).some((item) => item.kind === "plan");
}

function normalizeTodoStatus(status: unknown): TodoEntry["status"] {
  if (status === "in_progress" || status === "completed" || status === "cancelled") return status;
  return "pending";
}

/** Parse `builtin:update_todos` tool arguments into checklist rows. */
export function parseUpdateTodosArguments(argumentsJson: string): TodoEntry[] {
  try {
    const raw = JSON.parse(argumentsJson) as { todos?: unknown };
    if (!Array.isArray(raw.todos)) return [];
    return raw.todos
      .filter((t): t is Record<string, unknown> => t != null && typeof t === "object")
      .filter((t) => typeof t.id === "string" && typeof t.content === "string")
      .map((t) => ({
        id: t.id as string,
        content: t.content as string,
        status: normalizeTodoStatus(t.status),
      }));
  } catch {
    return [];
  }
}

/** Prefer the snapshot with the most progress (completed/cancelled), then longer lists. */
export function pickBestTodoSnapshot(candidates: readonly (readonly TodoEntry[] | undefined)[]): TodoEntry[] {
  let best: TodoEntry[] = [];
  let bestScore = -1;
  for (const list of candidates) {
    if (!list || list.length === 0) continue;
    const done = list.filter((t) => t.status === "completed" || t.status === "cancelled").length;
    const score = done * 1000 + list.length;
    if (score > bestScore) {
      bestScore = score;
      best = [...list];
    }
  }
  return best;
}

/** Latest `builtin:update_todos` arguments on the timeline (replay / event-order fallback). */
export function latestUpdateTodosFromItems(items: readonly RunItem[]): TodoEntry[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind !== "tool" || item.toolName !== "builtin:update_todos") continue;
    const parsed = parseUpdateTodosArguments(item.argumentsJson);
    if (parsed.length > 0) return parsed;
  }
  return [];
}

/** Resolve checklist rows for TodoPanel: run snapshot → tool args → single started row. */
export function resolveTodoPanelRows(
  runTodos: TodoEntry[] | undefined,
  items: readonly RunItem[] | undefined,
  started?: { todoId: string; content: string },
): TodoEntry[] {
  if (runTodos && runTodos.length > 0) return runTodos;
  const fromTool = items ? latestUpdateTodosFromItems(items) : [];
  if (fromTool.length > 0) return fromTool;
  if (started) {
    return [{ id: started.todoId, content: started.content, status: "in_progress" }];
  }
  return [];
}

/** Where the run's TodoPanel is anchored on the timeline; `null` = nothing renders it. */
export type TodoPanelAnchorSource = "plan" | "stream" | null;

/**
 * 待办卡的**唯一**持有片段。
 *
 * 流被 compaction / pause 切成多段时，每段各自是一个 `ActivityStreamFeed`，也各建一份锚点对象，
 * 共享的 `todoPanelShownRef` 在多 Feed 下不生效（各 Feed 挂载时重置、且“已显示”分支仍然渲染）。
 * 于是同一份清单会在两段里各插一次卡 —— 现场就是「过程区一张、结论下面又一张一样的」。
 * 这里按顺序取**第一个**含锚点的片段，调用方把其余片段整段抑制。
 */
export function pickTodoAnchorOwnerSegment(
  segments: readonly { key: string; items: readonly RunItem[] }[],
): string | null {
  for (const seg of segments) {
    if (todoPanelAnchorSource(seg.items) !== null) return seg.key;
  }
  return null;
}

/**
 * 时间线上到底有没有「渲染 TodoPanel 的锚点」。
 *
 * `null` 表示整条时间线没有任何锚点 —— 调用方必须兜底渲染，否则整个 run 一张待办卡片都没有。
 * 判据必须与 `buildStreamLines` 的插锚规则一致：
 * - Plan 构建把卡片挂在 PlanCard 之后（流内锚点被抑制）；
 * - `todoStarted` 会合成锚点；
 * - `builtin:update_todos` 只有**落地**（ok / failed）才插锚点，`running` / `awaiting` 不插。
 */
export function todoPanelAnchorSource(
  items: readonly RunItem[] | undefined,
  planTodos?: readonly TodoEntry[] | undefined,
): TodoPanelAnchorSource {
  const list = items ?? [];
  if (planTodos && planTodos.length > 0 && list.some((it) => it.kind === "plan")) return "plan";
  // `todoFinished` 与 `todoStarted` 同口径：两者在 `buildStreamLines` 里都会合成锚点。
  if (list.some((it) => it.kind === "todoStarted" || it.kind === "todoFinished")) return "stream";
  const settled = list.some(
    (it) =>
      it.kind === "tool" &&
      it.toolName === "builtin:update_todos" &&
      (it.state === "ok" || it.state === "failed"),
  );
  return settled ? "stream" : null;
}

/** Prefer live `run.todos`; fall back to the tool call payload when replay lags. */
export function todosForUpdateToolPanel(
  tool: ToolItem,
  runTodos?: TodoEntry[],
  items?: readonly RunItem[],
): TodoEntry[] {
  const fromRun = resolveTodoPanelRows(runTodos, items);
  if (fromRun.length > 0) return fromRun;
  return parseUpdateTodosArguments(tool.argumentsJson);
}
