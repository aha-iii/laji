import { parseArgs, toolShortName } from "@laji/client-core/shared/args";
import {
  parseApplyPatchHunks,
  parseUnifiedDiff,
  unifiedDiffFromTexts,
  type DiffLine,
} from "@laji/client-core/shared/diff";
import { applyWordHighlightsToLines, type WordDiffSegment } from "@laji/client-core/shared/word-diff";

import { extractDiffPreview } from "./run-activity";

function hunksToUnifiedDiff(path: string, hunks: Array<{ old: string; new: string }>): string {
  const norm = path.replace(/\\/g, "/");
  const body: string[] = [`--- a/${norm}`, `+++ b/${norm}`];
  for (const h of hunks) {
    const chunk = unifiedDiffFromTexts(h.old, h.new);
    if (chunk === "") continue;
    body.push(chunk);
  }
  return body.length > 2 ? body.join("\n") : "";
}

function resolveEditFilesPreview(argumentsJson: string, targetPath?: string): string {
  const args = parseArgs(argumentsJson);
  if (!args) return "";
  const ops = args["ops"];
  if (!Array.isArray(ops)) return "";

  const normTarget = targetPath?.replace(/\\/g, "/");
  const chunks: string[] = [];

  for (const op of ops) {
    if (op === null || typeof op !== "object") continue;
    const rec = op as Record<string, unknown>;
    const kind = rec["op"];
    const path = rec["path"];
    if (typeof path !== "string") continue;
    const normPath = path.replace(/\\/g, "/");
    if (normTarget && normPath !== normTarget) continue;

    if (kind === "replace") {
      const hunksRaw = rec["hunks"];
      if (!Array.isArray(hunksRaw)) continue;
      const hunks: Array<{ old: string; new: string }> = [];
      for (const h of hunksRaw) {
        if (h === null || typeof h !== "object") continue;
        const hr = h as Record<string, unknown>;
        if (typeof hr["old"] === "string" && typeof hr["new"] === "string") {
          hunks.push({ old: hr["old"], new: hr["new"] });
        }
      }
      if (hunks.length > 0) chunks.push(hunksToUnifiedDiff(path, hunks));
    } else if (kind === "create" && typeof rec["content"] === "string") {
      chunks.push(synthesizeNewFileDiff(path, rec["content"]));
    }
  }

  return chunks.join("\n");
}

/** Unified diff for one path inside a multi-file write tool. */
export function resolveWritePreviewForPath(
  toolName: string,
  argumentsJson: string,
  path: string,
  approvalPreview?: string,
  output?: string,
  writePreview?: string,
): string {
  const full = resolveWritePreview(toolName, argumentsJson, approvalPreview, output, writePreview);
  if (full === "") {
    return resolveEditFilesPreview(argumentsJson, path);
  }
  const short = toolShortName(toolName);
  if (short !== "edit_files") return full;

  const norm = path.replace(/\\/g, "/");
  const parsed = parseUnifiedDiff(full);
  let inFile = false;
  const lines: string[] = [];
  for (const l of parsed) {
    if (l.kind === "header") {
      const headerPath = l.text.replace(/^--- a\/|^\+\+\+ b\//, "").replace(/\\/g, "/");
      inFile = headerPath === norm || l.text.includes(norm);
      if (inFile) lines.push(l.text);
      continue;
    }
    if (inFile) lines.push(l.text);
  }
  return lines.length > 0 ? lines.join("\n") : resolveEditFilesPreview(argumentsJson, path);
}

export function fileBasename(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(i + 1) : norm;
}

export function fileExtension(path: string): string {
  const base = fileBasename(path);
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Unified diff text for inline file cards; falls back to tool arguments when replay has no preview. */
export function resolveWritePreview(
  toolName: string,
  argumentsJson: string,
  approvalPreview?: string,
  output?: string,
  writePreview?: string,
): string {
  const extracted = extractDiffPreview(approvalPreview, output ?? "");
  if (extracted !== "") return extracted;
  const started = writePreview?.trim() ?? "";
  if (started !== "") return started;

  const args = parseArgs(argumentsJson);
  if (!args) return "";

  if (toolName === "builtin:write_file" || toolName.endsWith(":write_file") || toolName === "write_file") {
    const path = args["path"];
    const content = args["content"];
    if (typeof path !== "string" || typeof content !== "string") return "";
    return synthesizeNewFileDiff(path, content);
  }

  if (toolName === "builtin:apply_patch" || toolName.endsWith(":apply_patch") || toolName === "apply_patch") {
    const path = args["path"];
    const hunks = parseApplyPatchHunks(argumentsJson);
    if (typeof path !== "string" || !hunks?.length) return "";
    return hunksToUnifiedDiff(path, hunks);
  }

  if (
    toolName === "builtin:edit_files" ||
    toolName.endsWith(":edit_files") ||
    toolName === "edit_files"
  ) {
    return resolveEditFilesPreview(argumentsJson);
  }

  return "";
}

function synthesizeNewFileDiff(path: string, content: string): string {
  const norm = path.replace(/\\/g, "/");
  const lines = content.split("\n");
  return [`--- /dev/null`, `+++ b/${norm}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n");
}

export type FileDiffDisplayLineKind = "add" | "del" | "context";

export interface FileDiffDisplayLine {
  kind: FileDiffDisplayLineKind;
  text: string;
  /** Source line number shown in the gutter (old side for del, new side for add/context). */
  lineNo?: number;
  /** Word-level highlights for paired −/+ modification lines. */
  segments?: WordDiffSegment[];
}

export interface DiffHunkBlock {
  added: number;
  removed: number;
  lines: FileDiffDisplayLine[];
  /** Leading/trailing context lines omitted when trimming a hunk for inline preview. */
  hiddenContext?: number;
  /** Context lines hidden before the first visible row (Cursor mid expand bar). */
  leadingHiddenContext?: number;
  /** Context lines hidden after the last visible row. */
  trailingHiddenContext?: number;
  /** Trimmed leading rows (numbered) — restored on context expand. */
  linesBefore?: FileDiffDisplayLine[];
  /** Trimmed trailing rows (numbered) — peek + restore on context expand. */
  linesAfter?: FileDiffDisplayLine[];
}

/** Segmented inline diff for Write harness (lines + expand affordances). */
export type WriteDiffSegment =
  | { kind: "lines"; lines: FileDiffDisplayLine[] }
  /** Cursor-style row: line peek + centered ∨ (hover). */
  | { kind: "gap"; hiddenLines: number; placement: "before" | "after"; peek: FileDiffDisplayLine }
  /** Footer inside scroll area when hunk still exceeds preview height budget. */
  | { kind: "more"; hiddenLines: number };

export type WriteDiffExpandPhase = "folded" | "context" | "all";

export interface WriteDiffViewModel {
  segments: WriteDiffSegment[];
  phase: WriteDiffExpandPhase;
}

interface DiffHunkChunk {
  header?: string;
  lines: FileDiffDisplayLine[];
}

function parseHunkHeader(text: string): { oldStart: number; newStart: number } | null {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
  if (!m) return null;
  return { oldStart: Number(m[1]), newStart: Number(m[2]) };
}

function advanceLineCounters(
  line: FileDiffDisplayLine,
  counters: { oldLine: number; newLine: number },
): void {
  if (line.kind === "context") {
    counters.oldLine += 1;
    counters.newLine += 1;
  } else if (line.kind === "del") {
    counters.oldLine += 1;
  } else {
    counters.newLine += 1;
  }
}

/** Attach VS Code-style gutter line numbers; skips leading lines omitted by trimContext. */
function assignLineNumbers(
  lines: FileDiffDisplayLine[],
  hunkHeader: string | undefined,
  skippedLeading: readonly FileDiffDisplayLine[],
): FileDiffDisplayLine[] {
  const parsed = hunkHeader ? parseHunkHeader(hunkHeader) : null;
  const counters = {
    oldLine: parsed?.oldStart ?? 1,
    newLine: parsed?.newStart ?? 1,
  };
  for (const line of skippedLeading) advanceLineCounters(line, counters);

  return lines.map((line) => {
    if (line.kind === "context") {
      const out = { ...line, lineNo: counters.newLine };
      advanceLineCounters(line, counters);
      return out;
    }
    if (line.kind === "del") {
      const out = { ...line, lineNo: counters.oldLine };
      advanceLineCounters(line, counters);
      return out;
    }
    const out = { ...line, lineNo: counters.newLine };
    advanceLineCounters(line, counters);
    return out;
  });
}

/** One card per @@ hunk (Cursor shows multiple cards for the same file). */
export function splitDiffHunks(text: string): DiffHunkBlock[] {
  const parsed = parseUnifiedDiff(text);
  const chunks: DiffHunkChunk[] = [];
  let buf: FileDiffDisplayLine[] = [];
  let currentHeader: string | undefined;

  const flush = () => {
    if (buf.length === 0) return;
    chunks.push({ header: currentHeader, lines: buf });
    buf = [];
    currentHeader = undefined;
  };

  for (const l of parsed) {
    if (l.kind === "header" || l.kind === "meta") continue;
    if (l.kind === "hunk") {
      flush();
      currentHeader = l.text;
      continue;
    }
    buf.push(toDisplayLine(l));
  }
  flush();

  if (chunks.length === 0) {
    const changed = parsed
      .filter((l) => l.kind === "add" || l.kind === "del")
      .map((l) => toDisplayLine(l));
    if (changed.length === 0) return [];
    return [summarizeBlock(assignLineNumbers(changed, undefined, []))];
  }

  return chunks.map(({ header, lines }) => {
    const trimmed = trimContext(lines, 3);
    const numbered = assignLineNumbers(trimmed.lines, header, trimmed.skippedLeading);
    const linesBefore =
      trimmed.skippedLeading.length > 0
        ? assignLineNumbers(trimmed.skippedLeading, header, [])
        : undefined;
    const linesAfter =
      trimmed.skippedTrailing.length > 0
        ? assignLineNumbers(trimmed.skippedTrailing, header, [...trimmed.skippedLeading, ...trimmed.lines])
        : undefined;
    return summarizeBlock(numbered, {
      hiddenContext: trimmed.hiddenContext,
      leadingHiddenContext: trimmed.leadingHiddenContext,
      trailingHiddenContext: trimmed.trailingHiddenContext,
      linesBefore,
      linesAfter,
    });
  });
}

function toDisplayLine(l: DiffLine): FileDiffDisplayLine {
  if (l.kind === "add") return { kind: "add", text: l.text.slice(1) };
  if (l.kind === "del") return { kind: "del", text: l.text.slice(1) };
  return { kind: "context", text: l.text.startsWith(" ") ? l.text.slice(1) : l.text };
}

function summarizeBlock(
  lines: FileDiffDisplayLine[],
  ctx?: {
    hiddenContext?: number;
    leadingHiddenContext?: number;
    trailingHiddenContext?: number;
    linesBefore?: FileDiffDisplayLine[];
    linesAfter?: FileDiffDisplayLine[];
  },
): DiffHunkBlock {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "add") added += 1;
    else if (l.kind === "del") removed += 1;
  }
  const hiddenContext = ctx?.hiddenContext ?? 0;
  const leadingHiddenContext = ctx?.leadingHiddenContext ?? 0;
  const trailingHiddenContext = ctx?.trailingHiddenContext ?? 0;
  return {
    added,
    removed,
    lines: applyWordHighlightsToLines(lines),
    hiddenContext: hiddenContext > 0 ? hiddenContext : undefined,
    leadingHiddenContext: leadingHiddenContext > 0 ? leadingHiddenContext : undefined,
    trailingHiddenContext: trailingHiddenContext > 0 ? trailingHiddenContext : undefined,
    linesBefore: ctx?.linesBefore?.length ? applyWordHighlightsToLines(ctx.linesBefore) : undefined,
    linesAfter: ctx?.linesAfter?.length ? applyWordHighlightsToLines(ctx.linesAfter) : undefined,
  };
}

/** Keep all add/del; cap leading/trailing context lines per hunk. */
function trimContext(
  lines: FileDiffDisplayLine[],
  cap: number,
): {
  lines: FileDiffDisplayLine[];
  hiddenContext: number;
  leadingHiddenContext: number;
  trailingHiddenContext: number;
  skippedLeading: FileDiffDisplayLine[];
  skippedTrailing: FileDiffDisplayLine[];
} {
  if (lines.length === 0 || cap <= 0) {
    return {
      lines,
      hiddenContext: 0,
      leadingHiddenContext: 0,
      trailingHiddenContext: 0,
      skippedLeading: [],
      skippedTrailing: [],
    };
  }
  const firstChange = lines.findIndex((l) => l.kind !== "context");
  const lastChange = lines.length - 1 - [...lines].reverse().findIndex((l) => l.kind !== "context");
  if (firstChange < 0) {
    const shown = lines.slice(0, cap * 2);
    const hidden = Math.max(0, lines.length - shown.length);
    return {
      lines: shown,
      hiddenContext: hidden,
      leadingHiddenContext: 0,
      trailingHiddenContext: hidden,
      skippedLeading: [],
      skippedTrailing: lines.slice(shown.length),
    };
  }
  const start = Math.max(0, firstChange - cap);
  const end = Math.min(lines.length, lastChange + cap + 1);
  let leadingHiddenContext = 0;
  for (let i = 0; i < start; i++) {
    if (lines[i]!.kind === "context") leadingHiddenContext += 1;
  }
  let trailingHiddenContext = 0;
  for (let i = end; i < lines.length; i++) {
    if (lines[i]!.kind === "context") trailingHiddenContext += 1;
  }
  return {
    lines: lines.slice(start, end),
    hiddenContext: leadingHiddenContext + trailingHiddenContext,
    leadingHiddenContext,
    trailingHiddenContext,
    skippedLeading: lines.slice(0, start),
    skippedTrailing: lines.slice(end),
  };
}

const PREVIEW_COLLAPSED = 24;

export function capHunkLines(
  block: DiffHunkBlock,
  expanded: boolean,
): { block: DiffHunkBlock; hidden: number; hiddenContext: number } {
  if (expanded || block.lines.length <= PREVIEW_COLLAPSED) {
    return { block, hidden: 0, hiddenContext: 0 };
  }
  const rest = block.lines.slice(PREVIEW_COLLAPSED);
  return {
    block: { ...block, lines: block.lines.slice(0, PREVIEW_COLLAPSED) },
    hidden: rest.length,
    hiddenContext: rest.filter((l) => l.kind === "context").length,
  };
}

function mergedHunkLines(hunk: DiffHunkBlock, phase: WriteDiffExpandPhase): FileDiffDisplayLine[] {
  if (phase === "folded") return hunk.lines;
  const before = hunk.linesBefore ?? [];
  const after = hunk.linesAfter ?? [];
  return [...before, ...hunk.lines, ...after];
}

function gapPeek(
  hunk: DiffHunkBlock,
  placement: "before" | "after",
): FileDiffDisplayLine | null {
  if (placement === "before") {
    const peek = hunk.linesBefore?.[hunk.linesBefore.length - 1] ?? hunk.lines[0];
    return peek ?? null;
  }
  return hunk.linesAfter?.[0] ?? hunk.lines[hunk.lines.length - 1] ?? null;
}

/**
 * Write harness inline diff (Cursor-style):
 * - folded: trimmed hunk + gap row(s) with peek + ∨
 * - context: full hunk context, still line-cap + footer 「查看更多」
 * - all: entire hunk, scroll inside pane
 */
export function buildWriteDiffViewModel(
  hunk: DiffHunkBlock,
  phaseOrLegacy: WriteDiffExpandPhase | boolean = "folded",
): WriteDiffViewModel {
  const phase: WriteDiffExpandPhase =
    phaseOrLegacy === true ? "all" : phaseOrLegacy === false ? "folded" : phaseOrLegacy;

  const segments: WriteDiffSegment[] = [];
  const revealContext = phase !== "folded";
  const revealAll = phase === "all";

  if (!revealContext && (hunk.linesBefore?.length ?? 0) > 0) {
    const peek = gapPeek(hunk, "before");
    if (peek) {
      segments.push({
        kind: "gap",
        hiddenLines: hunk.linesBefore!.length,
        placement: "before",
        peek,
      });
    }
  }

  const bodyLines = mergedHunkLines(hunk, revealContext ? "context" : "folded");
  const capped = capHunkLines({ ...hunk, lines: bodyLines }, revealAll);
  if (capped.block.lines.length > 0) {
    segments.push({ kind: "lines", lines: capped.block.lines });
  }

  if (!revealContext && (hunk.linesAfter?.length ?? 0) > 0) {
    const peek = gapPeek(hunk, "after");
    if (peek) {
      segments.push({
        kind: "gap",
        hiddenLines: hunk.linesAfter!.length,
        placement: "after",
        peek,
      });
    }
  }

  if (!revealAll && capped.hidden > 0) {
    segments.push({ kind: "more", hiddenLines: capped.hidden });
  }

  return { segments, phase };
}

export function isNewFileDiff(text: string): boolean {
  return text.includes("--- /dev/null") || text.includes("new file mode");
}

export function hunkCardTone(block: DiffHunkBlock): "added" | "mixed" {
  return block.removed > 0 ? "mixed" : "added";
}
