import { toolCategory } from "@laji/client-core/shared/args";
import type { ToolItem } from "@laji/client-core/shared/model";

import type { StreamLineData } from "./activity-stream-group";
import type { HarnessStreamCat } from "./harness-stream-kind";
import { shellDescription } from "./stream-tool-labels";

/**
 * Split a rendered piece list into batches: an interim prose row is the **heading** that opens a
 * batch, and every row up to the next heading belongs to it (see the Doubao-shaped timeline:
 * paragraph, then one folded row holding that paragraph's tools).
 *
 * Leading rows with no prose above them form a batch of their own — a run often starts working
 * before it narrates. Returned arrays keep the heading as their first element so the caller can
 * tell a headed batch from an unheaded one without carrying extra flags.
 */
export function groupPiecesByHeading<P>(pieces: readonly P[], isHeading: (piece: P) => boolean): P[][] {
  const groups: P[][] = [];
  let current: P[] | null = null;
  for (const piece of pieces) {
    if (isHeading(piece)) {
      current = [piece];
      groups.push(current);
      continue;
    }
    if (!current) {
      current = [];
      groups.push(current);
    }
    current.push(piece);
  }
  return groups;
}

export interface BatchFoldSummary {
  cat: HarnessStreamCat;
  /** Rows folded behind this one, for the `· N 步` tail. */
  steps: number;
  live: boolean;
  /** What this stretch is about — the `intent` the model wrote for its first call. Empty when no
   *  call in the batch carried one. */
  summary: string;
  /** 批里是否有真要执行的动作：有动作就必须折，标题还没到就先挂占位头。
   *  纯 Think / 叙述批没有动作，折起来只剩空壳，仍然平铺。 */
  hasWork: boolean;
}

/**
 * Opening sentence of a narration block, flattened to one line and capped — the fold row's
 * summary. Returns an empty string when there is nothing sayable.
 *
 * 句末点号：中文标点无条件算；ASCII 的 `. ! ?` 必须紧跟空白或到结尾才算句末。否则版本号、
 * 文件名里的点（`2.0.13`、`README.md`）会被当成句子结束，标题只剩前半句。
 */
export function firstSentence(text: string, maxChars = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const m = /[。！？]|[.!?](?= |$)/.exec(flat.slice(0, maxChars + 20));
  const cut = m && m.index > 0 ? flat.slice(0, m.index) : flat;
  const chars = Array.from(cut);
  return chars.length <= maxChars ? cut : `${chars.slice(0, maxChars).join("")}…`;
}

/** Category of the row itself, used to weight the batch's headline icon. */
function lineCat(line: StreamLineData): HarnessStreamCat {
  switch (line.kind) {
    case "tool-cmd":
    case "tool-wait":
    case "tool-shell-pending":
      return "shell";
    case "tool-write":
      return "write";
    case "files-changed":
      return "files";
    case "todo-step-bundle":
      return line.lines.length > 0 ? lineCat(line.lines[0]!) : "todos";
    case "tool-running":
    case "tool-plain": {
      const cat = toolCategory(line.tool.toolName);
      if (cat === "read") return "read";
      if (cat === "search") return "search";
      if (cat === "write") return "write";
      if (cat === "shell") return "shell";
      if (cat === "mcp") return "mcp";
      return "tool";
    }
    default:
      return "tool";
  }
}

/** 这一行是不是「此刻正在跑」——折叠头的意图就是跟着它换的。 */
function lineIsRunning(line: StreamLineData): boolean {
  switch (line.kind) {
    case "tool-running":
    case "tool-wait":
    case "tool-shell-pending":
      return true;
    case "tool-write":
      return line.running;
    case "subagent-control":
      return line.live;
    default:
      return false;
  }
}

/**
 * 折叠头写的是「此刻在干什么」，不是「这批第一件干了什么」。
 *
 * 一批工具是一个连续动作，模型几乎每步都写一句 `intent`。固定取第一条，头就钉在开头的动作上；
 * 取这批最后一条也不行——末尾可能是已经收工的那次调用。标题只认这两级：
 *   1. 模型自己写的 `intent`（它在哪都算数，不要求排在末尾）；
 *   2. shell 调用没写 `intent` 时，用模型给命令写的那句 `description`（`run_terminal` 的入参）；
 *   3. 都没有就不硬凑，交给占位头统一显示「继续处理任务」（命令摘要 `detail` 仍然不算标题）。
 */
function spokenTitle(tool: ToolItem): string {
  const intent = tool.intent?.trim();
  if (intent) return intent;
  return toolCategory(tool.toolName) === "shell" ? shellDescription(tool) : "";
}

function spokenIntent(lines: readonly StreamLineData[]): string {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!lineIsRunning(line) || !("tool" in line)) continue;
    const spoken = spokenTitle(line.tool);
    if (spoken) return firstSentence(spoken, 40);
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!("tool" in line)) continue;
    const spoken = spokenTitle(line.tool);
    if (spoken) return firstSentence(spoken, 40);
  }
  return "";
}

/** 行里带 `tool` 的（工具调用、审批、子 agent 控制）都算动作；文件变更与 todo bundle 同理。 */
function lineDoesWork(line: StreamLineData): boolean {
  return "tool" in line || line.kind === "files-changed" || line.kind === "todo-step-bundle";
}

/**
 * Shape of the row that hides a batch: icon category, row count, liveness, and the model's own
 * title. The head reads just `<intent>` — no fixed verb, no step count.
 *
 * `summary` may be empty for the first moment of a live batch: the title comes from the model's
 * `intent`, and folding is decided by `hasWork` instead. Caller renders a placeholder head while
 * `summary` is empty, so the topmost tool card never flashes bare above the fold.
 */
export function batchFoldSummary(lines: readonly StreamLineData[]): BatchFoldSummary {
  const counts: Record<"read" | "search" | "write" | "shell" | "other", number> = {
    read: 0,
    search: 0,
    write: 0,
    shell: 0,
    other: 0,
  };
  let live = false;
  for (const line of lines) {
    if (line.kind === "tool-running" || line.kind === "tool-wait" || line.kind === "tool-shell-pending") {
      live = true;
    }
    /** 折叠后行级呼吸全藏在批头后面，批头自己必须点亮：Write 在写、子 agent 在跑都算。 */
    if (line.kind === "tool-write" && line.running) live = true;
    if (line.kind === "subagent-control" && line.live) live = true;
    switch (lineCat(line)) {
      case "read":
        counts.read += 1;
        break;
      case "search":
        counts.search += 1;
        break;
      case "write":
      case "files":
        counts.write += 1;
        break;
      case "shell":
        counts.shell += 1;
        break;
      default:
        counts.other += 1;
    }
  }

  /** Icon follows the heaviest kind so a shell batch does not look like a file batch. */
  const weight: [HarnessStreamCat, number][] = [
    ["shell", counts.shell],
    ["write", counts.write],
    ["search", counts.search],
    ["read", counts.read],
    ["tool", counts.other],
  ];
  const dominant = weight.reduce((best, cur) => (cur[1] > best[1] ? cur : best), weight[0]!)[0];

  return {
    cat: dominant,
    steps: lines.length,
    live,
    hasWork: lines.some(lineDoesWork),
    summary: spokenIntent(lines),
  };
}
