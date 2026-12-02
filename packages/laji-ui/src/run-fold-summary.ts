import type { TodoEntry } from "@laji/client-core/shared/events";
import type { RunItem } from "@laji/client-core/shared/model";
import { buildStreamLines } from "./activity-stream-lines";
import { exploreStepLabel } from "./stream-tool-labels";

type WideT = (key: string, vars?: Record<string, string | number>) => string;

/** Shell 命令在末行里最多占这么多字符——超出部分省略，避免一行塌成两行。 */
const SHELL_CMD_MAX = 60;
/** 待办 / 工具行的文案上限：折叠条是抬头就能读完的一行，不是摘要面板。 */
const STEP_MAX = 48;

export type RunFoldSummary = {
  /**
   * 语义来源。前三档来自模型自己维护的任务清单（`builtin:update_todos`），
   * 是任务级的一句话说「这轮在干什么」；`tool` 是列表缺席时的机械兜底。
   */
  kind: "doing" | "next" | "done" | "tool";
  text: string;
};

function clip(text: string): string {
  const one = text.trim().replace(/\s+/g, " ");
  return one.length > STEP_MAX ? `${one.slice(0, STEP_MAX)}…` : one;
}

/** 机械兜底：最后一条工具行的标签——展开后同一行是同一句话。 */
function lastToolLabel(opts: {
  items: RunItem[];
  finalAssistantId: string | null;
  t: WideT;
  tn: (key: string, n: number) => string;
  now: number;
}): string {
  const { items, finalAssistantId, t, tn, now } = opts;
  if (items.length === 0) return "";
  const lines = buildStreamLines(items, now, finalAssistantId, t, tn, { terminal: true });
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (line.kind === "tool-running" || line.kind === "tool-plain") {
      const label = exploreStepLabel(line, t).trim();
      if (label !== "") return clip(label);
    } else if (line.kind === "tool-cmd") {
      const cmd = line.detail.trim();
      if (cmd !== "") {
        return `${t("stream.runShell")} · ${cmd.length > SHELL_CMD_MAX ? `${cmd.slice(0, SHELL_CMD_MAX)}…` : cmd}`;
      }
    } else if (line.kind === "tool-write" && line.path !== "") {
      return `${t("stream.edited")} ${line.path}`;
    }
  }
  return "";
}

/**
 * 折叠条末行（`docs/prototypes/harness-run-fold-styles.html:311` 的 H 案）。
 *
 * 首选任务是**模型自己给的清单**：`# Task list` 段要求多步任务用 `builtin:update_todos`
 * 逐步上报（`crates/laji-system-prompt/src/sections/tools/todos.rs`），所以 `in_progress`
 * 就是「当前这一步」、`pending` 就是「下一步」——任务级的说法，比从正文里抽句子可靠得多，
 * 也不需要再跑一次模型。清单缺席（两步以内的活、模型没建）才退回最后一条工具行。
 *
 * 顺序按「这轮停在哪」的真实含义排：
 * 1. `in_progress` → 正在做（Stop 截断、等待续跑、模型漏了收尾）；
 * 2. 第一个 `pending` → 下一步（run 被截断时，这才是用户想知道的）；
 * 3. 最后一个 `completed` → 最后完成（正常终态，清单已收尾）；
 * 4. 工具行兜底。
 *
 * 全空返回 `null`，调用方省掉末行，而不是硬编一句「无」。
 */
export function pickRunFoldSummary(opts: {
  items: RunItem[];
  todos: TodoEntry[];
  finalAssistantId: string | null;
  t: WideT;
  tn: (key: string, n: number) => string;
  /** Walks clock for the line builder; text does not depend on it. */
  now?: number;
}): RunFoldSummary | null {
  const { items, todos, finalAssistantId, t, tn, now = Date.now() } = opts;

  const doing = todos.find((todo) => todo.status === "in_progress" && todo.content.trim() !== "");
  if (doing) return { kind: "doing", text: clip(doing.content) };

  const next = todos.find((todo) => todo.status === "pending" && todo.content.trim() !== "");
  if (next) return { kind: "next", text: clip(next.content) };

  const done = [...todos].reverse().find((todo) => todo.status === "completed" && todo.content.trim() !== "");
  if (done) return { kind: "done", text: clip(done.content) };

  const tool = lastToolLabel({ items, finalAssistantId, t, tn, now });
  return tool === "" ? null : { kind: "tool", text: tool };
}
