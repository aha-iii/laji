import { toolCategory, toolTargetPath } from "@laji/client-core/shared/args";

import { lineLive, type StreamLineData } from "./activity-stream-group";
import { firstSentence } from "./stream-batch-title";
import { shellCommand, shellDescription } from "./stream-tool-labels";

function pathBasename(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(i + 1) : norm;
}

/** Tool / shell rows that belong under the preceding `todo-started` step. */
export function isNestableUnderTodoStep(line: StreamLineData): boolean {
  switch (line.kind) {
    case "tool-write":
    case "tool-wait":
    case "tool-cmd":
    case "tool-shell-pending":
    case "tool-running":
    case "tool-plain":
    case "subagent-control":
    case "approval":
    case "tool-harness-pending":
      return true;
    default:
      return false;
  }
}

function countStepKinds(lines: StreamLineData[]): { writes: number; shells: number; tools: number } {
  let writes = 0;
  let shells = 0;
  let tools = 0;
  for (const line of lines) {
    if (line.kind === "tool-write") {
      writes += 1;
      continue;
    }
    if (line.kind === "tool-running" && toolCategory(line.tool.toolName) === "write") {
      writes += 1;
      continue;
    }
    if (line.kind === "tool-wait" || line.kind === "tool-cmd" || line.kind === "tool-shell-pending") {
      shells += 1;
      continue;
    }
    if (line.kind === "tool-plain" || line.kind === "tool-running" || line.kind === "subagent-control") {
      tools += 1;
    }
  }
  return { writes, shells, tools };
}

export function todoStepBundleMeta(
  lines: StreamLineData[],
  t: (key: string, vars?: Record<string, string | number>) => string,
  tn: (key: string, n: number) => string,
): string {
  const { writes, shells, tools } = countStepKinds(lines);
  const parts: string[] = [];
  if (writes > 0) parts.push(tn("stream.todoStepMetaWrites", writes));
  if (shells > 0) parts.push(tn("stream.todoStepMetaShells", shells));
  if (tools > 0) parts.push(tn("stream.todoStepMetaTools", tools));
  return parts.join(" · ");
}

/** Live preview for the todo step summary (what is running inside the bundle). */
export function todoStepActivePreview(
  lines: StreamLineData[],
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | null {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!lineLive(line)) continue;
    if (line.kind === "tool-write") {
      const file = pathBasename(line.path);
      return t("stream.todoStepRunningWrite", { file });
    }
    if (line.kind === "tool-running") {
      const cat = toolCategory(line.tool.toolName);
      if (cat === "write") {
        const p = line.path ?? toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
        if (p) return t("stream.todoStepRunningWrite", { file: pathBasename(p) });
      }
    }
    if (line.kind === "tool-wait" || line.kind === "tool-cmd" || line.kind === "tool-shell-pending") {
      /** 标题先说「这一步要干什么」：模型的动作短语 → 模型给命令写的一句话 → 命令原文。 */
      const spoken = line.tool.intent?.trim() || shellDescription(line.tool);
      if (spoken) return `${t("stream.todoStepRunningShell")} · ${firstSentence(spoken, 40)}`;
      const cmd = shellCommand(line.tool) || (line.kind === "tool-cmd" ? line.detail : "");
      const snippet = cmd.replace(/\s+/g, " ").trim().slice(0, 56);
      return snippet ? `${t("stream.todoStepRunningShell")} · ${snippet}` : t("stream.todoStepRunningShell");
    }
  }
  return null;
}

export interface BundleTodoStepLinesOptions {
  /** Current in_progress todo id — bundle stays live before first nested tool row. */
  activeTodoId?: string | null;
}

/**
 * Fold tool rows that belong to each `todo-started` step into collapsible bundles
 * (prototype: todo-step-bundle).
 *
 * 归属边界是**下一个 todo-started**，不是"有没有被 Think 打断"：步骤期间的所有
 * 工具行（Shell / 写文件 / 普通工具，无论中间隔了几个 Think / Note）都属于该步骤，
 * 全部收进 bundle；Think / Note / 压缩行等叙事行保持原相对顺序，跟在 bundle 后面。
 */
export function bundleTodoStepLines(
  lines: StreamLineData[],
  opts: BundleTodoStepLinesOptions = {},
): StreamLineData[] {
  const activeTodoId = opts.activeTodoId ?? null;
  const out: StreamLineData[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind !== "todo-started") {
      out.push(line);
      i += 1;
      continue;
    }
    const start = line;
    i += 1;
    const children: StreamLineData[] = [];
    // 步骤边界内的一切都归这步：工具行 + Think + 结论 Note。叙事与工具本就是
    // 同一步骤的产物，漏在时间线上会把步骤搅碎（用户已确认要全收）。
    //
    // `todo-finished` 是「这一段工作收尾」的痕迹，属于它前面那一段工作区间 —— 模型跳步
    //（pending → completed）时 reducer 会补一条终态行，但那一行**没有自己的开始行**，
    // 也没有自己的工作：留在顶层就是一条和任何折叠都对不上的孤立「已完成」行（既与顶部
    // 清单卡重复，展开后又是空的）。所以连续的终态行收进本 bundle，作为这段工作区间的收尾；
    // 之后的行照旧回到顶层，保持可见。
    // 注意：children 为空也要保留 bundle 行——todo-started 是「每个任务开始」的
    // 进度标记（reducer 对每个新 in_progress 待办都合成一条），丢掉它用户就看不到
    // 每一步的开始了。
    while (i < lines.length) {
      const child = lines[i]!;
      if (child.kind === "todo-started") break;
      // 清单卡的锚点必须留在顶层：折进 body 等于把整张待办卡藏起来。
      if (child.kind === "todo-panel-anchor") break;
      children.push(child);
      i += 1;
      if (child.kind !== "todo-finished") continue;
      while (i < lines.length && lines[i]!.kind === "todo-finished") {
        children.push(lines[i]!);
        i += 1;
      }
      break;
    }
    const live =
      children.some(lineLive) || (activeTodoId !== null && start.todoId === activeTodoId);
    out.push({
      key: start.key,
      kind: "todo-step-bundle",
      content: start.content,
      todoId: start.todoId,
      live,
      lines: children,
    });
  }
  return out;
}
