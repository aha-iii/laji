import { toolCategory, toolTargetPath } from "../../shared/args";
import type { FileChange } from "../../shared/events";
import type { ToolItem } from "../../shared/model";
import { isReadExploreLine, isSearchExploreLine } from "../stream-tool-labels";

export type StreamLineData =
  | { key: string; kind: "reasoning"; words: number; text: string; live: boolean; durationMs?: number; startedAtMs?: number }
  | { key: string; kind: "interim"; words: number; text: string; live: boolean; durationMs?: number; startedAtMs?: number }
  | { key: string; kind: "files-changed"; checkpointId: string; files: FileChange[] }
  | { key: string; kind: "tool-running"; label: string; detail?: string; path?: string; tool: ToolItem }
  | { key: string; kind: "tool-wait"; elapsedMs: number; detail?: string; tool: ToolItem }
  | { key: string; kind: "tool-cmd"; detail: string; tool: ToolItem; failed: boolean }
  | { key: string; kind: "tool-plain"; label: string; detail?: string; path?: string; faded: boolean; failed: boolean; tool: ToolItem }
  | { key: string; kind: "tool-write"; path: string; preview: string; failed: boolean; running: boolean; tool: ToolItem }
  | { key: string; kind: "approval"; tool: ToolItem }
  | { key: string; kind: "todo-panel-anchor"; tool: ToolItem };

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

function pathFromLine(line: StreamLineData): string | null {
  if (line.kind === "tool-write") return line.path;
  if (line.path) return line.path;
  if (line.kind === "tool-running" || line.kind === "tool-plain" || line.kind === "tool-cmd") {
    const p = toolTargetPath(line.tool.toolName, line.tool.argumentsJson);
    return p ?? line.path ?? null;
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

/** Read / search / MCP discovery — Cursor folds these under “Explored N …”. */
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

function lineLive(line: StreamLineData): boolean {
  if (line.kind === "reasoning" || line.kind === "interim") return line.live;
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
const INLINE_EXPLORE_MAX = 1;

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
