// Unified-diff helpers for the approval card and the editor diff view.

export type DiffLineKind = "add" | "del" | "hunk" | "header" | "meta" | "context";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "header";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (
    line.startsWith("diff ") ||
    line.startsWith("index ") ||
    line.startsWith("new file") ||
    line.startsWith("deleted file") ||
    line.startsWith("\\ No newline")
  ) {
    return "meta";
  }
  return "context";
}

export function parseUnifiedDiff(text: string): DiffLine[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((l) => ({ kind: classifyDiffLine(l), text: l }));
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "add") added += 1;
    else if (l.kind === "del") removed += 1;
  }
  return { added, removed };
}

/**
 * Reconstruct the "before" and "after" sides from a unified diff. Only hunk
 * bodies are recovered, so the result is a fragment of each file, which is
 * sufficient for a side-by-side editor view when the original file is not
 * available (e.g. MCP tools). Returns `null` when the text has no hunk.
 */
export function splitUnifiedDiff(text: string): { before: string; after: string } | null {
  const lines = parseUnifiedDiff(text);
  if (!lines.some((l) => l.kind === "hunk")) {
    return null;
  }
  const before: string[] = [];
  const after: string[] = [];
  let inHunk = false;
  for (const l of lines) {
    switch (l.kind) {
      case "hunk":
        inHunk = true;
        break;
      case "header":
      case "meta":
        break;
      case "add":
        if (inHunk) after.push(l.text.slice(1));
        break;
      case "del":
        if (inHunk) before.push(l.text.slice(1));
        break;
      case "context":
        if (inHunk) {
          const body = l.text.startsWith(" ") ? l.text.slice(1) : l.text;
          before.push(body);
          after.push(body);
        }
        break;
    }
  }
  return { before: before.join("\n"), after: after.join("\n") };
}

interface PatchHunk {
  old: string;
  new: string;
}

/**
 * Compute the file content a write tool would produce, given the current
 * content. Mirrors the daemon builtins: `write_file` replaces the whole file,
 * `apply_patch` replaces each unique `old` with `new`. Returns `null` when the
 * tool is not a known write tool, arguments are malformed, or a hunk does not
 * apply (missing / ambiguous `old`), in which case callers fall back to the
 * daemon-provided unified diff text.
 */
export function computeProposedContent(
  toolName: string,
  argumentsJson: string,
  currentContent: string | null,
): string | null {
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (args === null || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  if (toolName === "builtin:write_file") {
    return typeof a["content"] === "string" ? (a["content"] as string) : null;
  }
  if (toolName === "builtin:apply_patch") {
    if (currentContent === null || !Array.isArray(a["hunks"])) return null;
    let out = currentContent;
    for (const h of a["hunks"] as unknown[]) {
      if (!isPatchHunk(h)) return null;
      const first = out.indexOf(h.old);
      if (first < 0 || out.indexOf(h.old, first + 1) >= 0) {
        return null;
      }
      out = out.slice(0, first) + h.new + out.slice(first + h.old.length);
    }
    return out;
  }
  return null;
}

function isPatchHunk(h: unknown): h is PatchHunk {
  return (
    h !== null &&
    typeof h === "object" &&
    typeof (h as PatchHunk).old === "string" &&
    typeof (h as PatchHunk).new === "string" &&
    (h as PatchHunk).old.length > 0
  );
}

/** Split on `\n`; a trailing newline does not add an extra empty row. */
export function splitDiffTextLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type LineDiffTag = "equal" | "insert" | "delete";

interface LineDiffOp {
  tag: LineDiffTag;
  text: string;
}

/** LCS line diff (Myers-style table backtrack). */
function diffLineOps(oldLines: string[], newLines: string[]): LineDiffOp[] {
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  const rev: LineDiffOp[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      rev.push({ tag: "equal", text: oldLines[i - 1]! });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      rev.push({ tag: "insert", text: newLines[j - 1]! });
      j -= 1;
    } else {
      rev.push({ tag: "delete", text: oldLines[i - 1]! });
      i -= 1;
    }
  }
  rev.reverse();
  return rev;
}

interface UnifiedHunkRange {
  start: number;
  end: number;
}

/** Group non-equal ops into hunks with leading/trailing context lines. */
function unifiedHunkRanges(ops: LineDiffOp[], contextRadius: number): UnifiedHunkRange[] {
  const changeIdx: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]!.tag !== "equal") changeIdx.push(k);
  }
  if (changeIdx.length === 0) return [];

  const ranges: UnifiedHunkRange[] = [];
  let start = Math.max(0, changeIdx[0]! - contextRadius);
  let end = Math.min(ops.length - 1, changeIdx[0]! + contextRadius);

  for (let c = 1; c < changeIdx.length; c++) {
    const idx = changeIdx[c]!;
    const nextStart = Math.max(0, idx - contextRadius);
    const nextEnd = Math.min(ops.length - 1, idx + contextRadius);
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd);
    } else {
      ranges.push({ start, end });
      start = nextStart;
      end = nextEnd;
    }
  }
  ranges.push({ start, end });
  return ranges;
}

function countOldNewInRange(ops: LineDiffOp[], start: number, end: number): { oldCount: number; newCount: number } {
  let oldCount = 0;
  let newCount = 0;
  for (let k = start; k <= end; k++) {
    const op = ops[k]!;
    if (op.tag === "equal") {
      oldCount += 1;
      newCount += 1;
    } else if (op.tag === "delete") {
      oldCount += 1;
    } else {
      newCount += 1;
    }
  }
  return { oldCount, newCount };
}

function oldLineNumberBefore(ops: LineDiffOp[], index: number): number {
  let n = 1;
  for (let k = 0; k < index; k++) {
    if (ops[k]!.tag !== "insert") n += 1;
  }
  return n;
}

function newLineNumberBefore(ops: LineDiffOp[], index: number): number {
  let n = 1;
  for (let k = 0; k < index; k++) {
    if (ops[k]!.tag !== "delete") n += 1;
  }
  return n;
}

/**
 * Build unified-diff hunk bodies for one old/new text pair (3-line context by default).
 * Used when the daemon preview is unavailable and we synthesize from patch hunks.
 */
export function unifiedDiffFromTexts(oldText: string, newText: string, contextRadius = 3): string {
  const oldLines = splitDiffTextLines(oldText);
  const newLines = splitDiffTextLines(newText);
  if (oldLines.length === 0 && newLines.length === 0) return "";

  const ops = diffLineOps(oldLines, newLines);
  const ranges = unifiedHunkRanges(ops, contextRadius);
  if (ranges.length === 0) {
    // Whitespace-only or identical after normalization — show as replace block.
    if (oldText === newText) return "";
    const body: string[] = [`@@ -1,${Math.max(oldLines.length, 1)} +1,${Math.max(newLines.length, 1)} @@`];
    for (const line of oldLines) body.push(`-${line}`);
    for (const line of newLines) body.push(`+${line}`);
    return body.join("\n");
  }

  const out: string[] = [];
  for (const { start, end } of ranges) {
    const { oldCount, newCount } = countOldNewInRange(ops, start, end);
    const oldStart = oldLineNumberBefore(ops, start);
    const newStart = newLineNumberBefore(ops, start);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = start; k <= end; k++) {
      const op = ops[k]!;
      if (op.tag === "equal") out.push(` ${op.text}`);
      else if (op.tag === "delete") out.push(`-${op.text}`);
      else out.push(`+${op.text}`);
    }
  }
  return out.join("\n");
}

/** Full unified diff with `---` / `+++` headers for one file path. */
export function unifiedDiffForPath(path: string, oldText: string, newText: string, contextRadius = 3): string {
  const norm = path.replace(/\\/g, "/");
  const body = unifiedDiffFromTexts(oldText, newText, contextRadius);
  if (body === "") return "";
  return [`--- a/${norm}`, `+++ b/${norm}`, body].join("\n");
}

/** Parsed hunk from `builtin:apply_patch` arguments. */
export interface ApplyPatchHunk {
  index: number;
  old: string;
  new: string;
}

export function supportsHunkApproval(toolName: string): boolean {
  return toolName === "builtin:apply_patch";
}

export function parseApplyPatchHunks(argumentsJson: string): ApplyPatchHunk[] | null {
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (args === null || typeof args !== "object") return null;
  const hunks = (args as Record<string, unknown>)["hunks"];
  if (!Array.isArray(hunks)) return null;
  const out: ApplyPatchHunk[] = [];
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    if (!isPatchHunk(h)) return null;
    out.push({ index: i, old: h.old, new: h.new });
  }
  return out.length > 0 ? out : null;
}

/** Keep hunks whose index is not in `rejected`; returns new arguments JSON or null if invalid/empty. */
export function filterApplyPatchHunks(
  argumentsJson: string,
  rejected: ReadonlySet<number>,
): string | null {
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (args === null || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  if (!Array.isArray(a["hunks"])) return null;
  const kept: PatchHunk[] = [];
  for (let i = 0; i < (a["hunks"] as unknown[]).length; i++) {
    if (rejected.has(i)) continue;
    const h = (a["hunks"] as unknown[])[i];
    if (!isPatchHunk(h)) return null;
    kept.push(h);
  }
  if (kept.length === 0) return null;
  return JSON.stringify({ ...a, hunks: kept });
}
