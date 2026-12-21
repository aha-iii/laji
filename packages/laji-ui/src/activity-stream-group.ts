import { toolCategory, toolTargetPath } from "@laji/client-core/shared/args";
import type { FileChange } from "@laji/client-core/shared/events";
import type { ErrorItem, ToolItem } from "@laji/client-core/shared/model";
import { isReadExploreLine, isSearchExploreLine } from "./stream-tool-labels";

export type StreamLineData =
  | { key: string; kind: "reasoning"; words: number; text: string; live: boolean; durationMs?: number; startedAtMs?: number }
  | { key: string; kind: "interim"; words: number; text: string; live: boolean; durationMs?: number; startedAtMs?: number }
  | { key: string; kind: "files-changed"; checkpointId: string; files: FileChange[] }
  | { key: string; kind: "tool-running"; label: string; detail?: string; path?: string; tool: ToolItem }
  | { key: string; kind: "tool-wait"; elapsedMs: number; detail?: string; tool: ToolItem }
  | { key: string; kind: "tool-cmd"; detail: string; tool: ToolItem; failed: boolean }
  | { key: string; kind: "tool-plain"; label: string; detail?: string; path?: string; faded: boolean; failed: boolean; tool: ToolItem }
  | { key: string; kind: "tool-write"; path: string; preview: string; failed: boolean; running: boolean; tool: ToolItem }
  | { key: string; kind: "tool-shell-pending"; tool: ToolItem }
  | { key: string; kind: "approval"; tool: ToolItem }
  | { key: string; kind: "tool-harness-pending"; tool: ToolItem }
  | { key: string; kind: "todo-panel-anchor"; tool: ToolItem }
  | {
      key: string;
      kind: "todo-panel-anchor";
      /** No `update_todos` row in this timeline: the step that opened the checklist seeds the card. */
      startedTodo: { todoId: string; content: string };
    }
  | { key: string; kind: "todo-started"; content: string; todoId: string }
  | { key: string; kind: "todo-finished"; content: string; todoId: string; status: "completed" | "cancelled" }
  | {
      key: string;
      kind: "todo-step-bundle";
      content: string;
      todoId: string;
      live: boolean;
      lines: StreamLineData[];
    }
  | { key: string; kind: "subagent-control"; tool: ToolItem; live: boolean; failed: boolean }
  | { key: string; kind: "desktop-live"; tool: ToolItem; live: boolean; failed: boolean; elapsedMs: number }
  | {
      key: string;
      kind: "compact";
      beforeTokens: number;
      afterTokens: number;
      /** 本次压缩里被降级成文本占位符的图片数；`undefined`/0 = 无图参与。 */
      strippedImages?: number;
      /** 被降采样（缩图）后保留的图片数。 */
      downsampledImages?: number;
      /** 仍可回看的原图/资产路径，UI 用它「查看原图」或重新贴回。 */
      omittedImagePaths?: string[];
    }
  | {
      key: string;
      kind: "memory";
      action: string;
      outcome: string;
      note: string;
      entryId: string;
      reason: string;
    }
  | { key: string; kind: "error"; item: ErrorItem };

export type StreamBlock =
  | { kind: "line"; line: StreamLineData }
  | {
      kind: "file-explore";
      key: string;
      readCount: number;
      searchCount: number;
      /** Distinct workspace paths touched (reads + searches). */
      paths: string[];
      hasRead: boolean;
      hasWrite: boolean;
      live: boolean;
      lines: StreamLineData[];
    };

/** Stable React key for a stream block (`line` rows carry key on `line`, not on the block). */
export function streamBlockKey(block: StreamBlock): string {
  return block.kind === "line" ? block.line.key : block.key;
}

function pathFromLine(line: StreamLineData): string | null {
  if (line.kind === "tool-write") return line.path;
  if ("path" in line && line.path) return line.path;
  if (line.kind === "tool-running" || line.kind === "tool-plain" || line.kind === "tool-cmd") {
    return toolTargetPath(line.tool.toolName, line.tool.argumentsJson) ?? null;
  }
  return null;
}

function isReadLine(line: StreamLineData): boolean {
  if (line.kind === "tool-plain" && line.path) {
    return toolCategory(line.tool.toolName) === "read";
  }
  if (line.kind === "tool-running") {
    return toolCategory(line.tool.toolName) === "read" && Boolean(line.path);
  }
  return false;
}

function isWriteLine(line: StreamLineData): boolean {
  return line.kind === "tool-write" || (line.kind === "tool-running" && toolCategory(line.tool.toolName) === "write");
}

/** Read / search / MCP discovery — Cursor folds these under “Explored N …”.
 * 进行中的 MCP 也必须折进组，否则组头还在预览上一步读取，MCP 自己在组外各露一行。 */
function shouldFoldIntoExplore(line: StreamLineData): boolean {
  if (line.kind === "files-changed") return false;
  if (line.kind === "tool-plain") {
    const cat = toolCategory(line.tool.toolName);
    return cat === "read" || cat === "search" || cat === "mcp";
  }
  if (line.kind === "tool-running") {
    const cat = toolCategory(line.tool.toolName);
    return cat === "read" || cat === "search" || cat === "mcp";
  }
  return false;
}

export function lineLive(line: StreamLineData): boolean {
  if (line.kind === "todo-step-bundle") return line.live;
  if (line.kind === "reasoning" || line.kind === "interim") return line.live;
  if (line.kind === "subagent-control") return line.live;
  if (line.kind === "tool-write") return line.running;
  if (line.kind === "tool-running" || line.kind === "tool-wait") return true;
  return false;
}

function collectPaths(lines: StreamLineData[]): string[] {
  const set = new Set<string>();
  for (const line of lines) {
    const p = pathFromLine(line);
    if (p) set.add(p.replace(/\\/g, "/"));
  }
  return [...set];
}

/** Cursor-style grouping: consecutive read/search steps fold into one “Explored …” row. */
const INLINE_EXPLORE_MAX = 0;

export interface GroupExploreOptions {
  /** Max explore steps to leave inline before folding; default 1. */
  minInline?: number;
  /** When true: each read/search is its own row. Default false → collapsible “Explored …” group. */
  flatExplore?: boolean;
}

export function groupFileExploreLines(lines: StreamLineData[], opts?: GroupExploreOptions): StreamBlock[] {
  const minInline = opts?.flatExplore ? Number.MAX_SAFE_INTEGER : (opts?.minInline ?? INLINE_EXPLORE_MAX);
  const out: StreamBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!shouldFoldIntoExplore(line)) {
      out.push({ kind: "line", line });
      i += 1;
      continue;
    }
    const batch: StreamLineData[] = [];
    while (i < lines.length && shouldFoldIntoExplore(lines[i]!)) {
      batch.push(lines[i]!);
      i += 1;
    }
    if (batch.length <= minInline) {
      for (const ln of batch) {
        out.push({ kind: "line", line: ln });
      }
      continue;
    }
    const paths = collectPaths(batch);
    const readCount = batch.filter(isReadExploreLine).length;
    const searchCount = batch.filter(isSearchExploreLine).length;
    out.push({
      kind: "file-explore",
      key: `explore-${batch[0]!.key}`,
      readCount,
      searchCount,
      paths,
      hasRead: batch.some((l) => {
        if (l.kind !== "tool-plain" && l.kind !== "tool-running") return false;
        const cat = toolCategory(l.tool.toolName);
        return cat === "read" || cat === "search" || cat === "mcp";
      }),
      hasWrite: false,
      live: batch.some(lineLive),
      lines: batch,
    });
  }
  return out;
}

export function exploreLineVisibleInGroup(_line: StreamLineData): boolean {
  return false;
}

export { isReadLine, isWriteLine };
