import { groupFileExploreLines, type StreamBlock } from "./activity-stream-group";
import { buildStreamLines } from "./activity-stream-lines";
import { coalesceThoughtPhases, finalizeThoughtDurations } from "./cursor-stream";
import { bundleTodoStepLines } from "./todo-step-bundle";
import type { RunItem } from "@laji/client-core/shared/model";

export interface ActivityStreamPipelineOptions {
  /** Flat read/search rows (no “Explored …” fold). Default true (Conversation UI). */
  flatExplore?: boolean;
  /** Keep interim assistant prose in the thought row. Used only when `appendOnly: false`. */
  mergeInterim?: boolean;
  /**
   * Conversation timeline: interim assistant prose gets its own `Note` row instead of being
   * folded into the `Think` row (assistant text must never render under the reasoning label).
   */
  interimOwnRow?: boolean;
  /** Final answer bubble owns the last assistant message; omit it from the stream timeline. */
  omitFinalAssistant?: boolean;
  /** Full run timeline for thought tail / duration when `items` is a segment slice. */
  allItems?: RunItem[];
  terminal?: boolean;
  /** Plan build renders TodoPanel after PlanCard; skip inline stream anchor. */
  suppressTodoPanelAnchor?: boolean;
  /** 中断原因已并进 Pause 行：不重复渲染 daemon 重启的灰记录。 */
  suppressDaemonRestartRow?: boolean;
  /** Shared across stream segments — only one TodoPanel anchor per run timeline. */
  todoPanelAnchor?: { anchored: boolean };
  /** Marks the active todo step bundle live before nested tools appear. */
  activeTodoId?: string | null;
  suppressAssistantIds?: ReadonlySet<string>;
  /**
   * Conversation UI default: one `RunItem` → one stream row.
   * Set `appendOnly: false` only for share/export HTML (coalesce + explore groups).
   */
  appendOnly?: boolean;
}

function linesToBlocks(lines: ReturnType<typeof buildStreamLines>): StreamBlock[] {
  return lines.map((line) => ({ kind: "line" as const, line }));
}

/**
 * Memory（记忆写入/会话摘要）与上下文压缩行的可见性过滤（设置 → 对话，两个独立开关）。
 * 必须在源头（进入任何渲染路径之前）过滤：活动流有主时间线与 interleavedChunks
 * （问答/计划卡之间的流片段）两条渲染路径，只滤主时间线会被后者绕过。
 */
export function filterHiddenRunItems(
  items: readonly RunItem[],
  showMemoryRows: boolean,
  showCompactRows: boolean,
): RunItem[] {
  if (showMemoryRows && showCompactRows) return [...items];
  return items.filter(
    (it) =>
      (showMemoryRows || it.kind !== "memoryWritten") &&
      (showCompactRows || it.kind !== "contextCompacted"),
  );
}

/** Items → stream rows. Default append-only; coalesce/group only when `appendOnly: false`. */
export function buildActivityStreamBlocks(
  items: RunItem[],
  now: number,
  finalAssistantId: string | null,
  t: (key: string, vars?: Record<string, string | number>) => string,
  tn: (key: string, n: number) => string,
  opts: ActivityStreamPipelineOptions = {},
): StreamBlock[] {
  const appendOnly = opts.appendOnly ?? true;
  const flatExplore = opts.flatExplore ?? appendOnly;
  const mergeInterim = opts.mergeInterim ?? true;
  const omitFinalAssistant = opts.omitFinalAssistant ?? false;
  const allItems = opts.allItems ?? items;
  const terminal = opts.terminal ?? false;
  const suppressTodoPanelAnchor = opts.suppressTodoPanelAnchor ?? false;
  const raw = buildStreamLines(items, now, finalAssistantId, t, tn, {
    omitFinalAssistant,
    allItems,
    terminal,
    suppressTodoPanelAnchor,
    suppressDaemonRestartRow: opts.suppressDaemonRestartRow,
    todoPanelAnchor: opts.todoPanelAnchor,
    suppressAssistantIds: opts.suppressAssistantIds,
  });
  const bundled = bundleTodoStepLines(raw, { activeTodoId: opts.activeTodoId ?? null });
  if (appendOnly) {
    return linesToBlocks(finalizeThoughtDurations(bundled, allItems, now));
  }
  const merged = coalesceThoughtPhases(bundled, { mergeInterim, interimOwnRow: opts.interimOwnRow === true });
  const lines = finalizeThoughtDurations(merged, allItems, now);
  return groupFileExploreLines(lines, { flatExplore });
}
