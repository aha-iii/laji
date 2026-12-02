/** Repair common model Markdown mistakes before marked parse (tables, stray fences). */

import { repairCjkEmphasis } from "./repair-cjk-emphasis";

const TABLE_ROW_STRICT = /^\s*\|.+\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|[\s:|\-]+\|\s*$/;

const FENCE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

/** GFM table row: leading pipe + at least one column boundary (tolerant of missing trailing pipe). */
export function isLikelyTableRow(line: string): boolean {
  const t = line.trim();
  if (!t.startsWith("|")) return false;
  return (t.match(/\|/g)?.length ?? 0) >= 2;
}

export function isTableRowLine(line: string): boolean {
  return isLikelyTableRow(line);
}

export function isTableSeparatorLine(line: string): boolean {
  return TABLE_SEPARATOR.test(line.trim());
}

function normalizeTableRowLine(line: string): string {
  const t = line.trim();
  if (!isLikelyTableRow(t)) return line;
  if (TABLE_ROW_STRICT.test(t)) return t;
  return t.endsWith("|") ? t : `${t} |`;
}

/** True when all non-empty lines are pipe table rows (≥1 row; ≥2 for free-standing blocks). */
export function looksLikeMarkdownTableBody(text: string, minRows = 2): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length < minRows) return false;
  const tableLines = lines.filter((l) => isLikelyTableRow(l) || isTableSeparatorLine(l));
  return tableLines.length === lines.length;
}

/** Fence body is mostly pipe rows (model wrapped a broken table in ```). */
export function predominantlyTableBody(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return false;
  const tableLines = lines.filter((l) => isLikelyTableRow(l) || isTableSeparatorLine(l));
  return tableLines.length >= 1 && tableLines.length / lines.length >= 0.85;
}

export function shouldTreatFenceAsTable(text: string): boolean {
  return looksLikeMarkdownTableBody(text, 1) || predominantlyTableBody(text);
}

/** Merge pipe-row blocks; drop blank lines / duplicate separators inside a table. */
export function consolidatePipeTables(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;
  let seenHeader = false;
  let seenSep = false;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const isRow = isLikelyTableRow(line);
    const isSep = isTableSeparatorLine(line);

    if (!isRow && !isSep) {
      out.push(line);
      i++;
      seenHeader = false;
      seenSep = false;
      continue;
    }

    if (!seenHeader) {
      seenHeader = true;
      seenSep = false;
      out.push(normalizeTableRowLine(line));
      i++;
      continue;
    }

    if (!seenSep && isSep) {
      seenSep = true;
      out.push(line.trim());
      i++;
      continue;
    }

    if (seenSep && isSep) {
      i++;
      continue;
    }

    if (isRow) {
      out.push(normalizeTableRowLine(line));
      i++;
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join("\n");
}

/** Remove blank lines that break GFM tables mid-body. */
export function removeBlankLinesInsideTables(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const isTableLine = isLikelyTableRow(line) || isTableSeparatorLine(line);

    if (isTableLine) {
      inTable = true;
      out.push(line);
      continue;
    }

    if (inTable && trimmed === "") {
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === "") j++;
      if (j < lines.length && (isLikelyTableRow(lines[j]!) || isTableSeparatorLine(lines[j]!))) {
        continue;
      }
      inTable = false;
      out.push(line);
      continue;
    }

    inTable = false;
    out.push(line);
  }

  return out.join("\n");
}

/** Reattach pipe rows that follow a table after an accidental paragraph break (no header repeat). */
export function rejoinDetachedTableRows(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed !== "" && isLikelyTableRow(line)) {
      let k = out.length - 1;
      while (k >= 0 && out[k]!.trim() === "") k--;
      if (k >= 0) {
        const prev = out[k]!;
        if (isLikelyTableRow(prev) || isTableSeparatorLine(prev)) {
          while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
          out.push(normalizeTableRowLine(line));
          continue;
        }
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

const LOOSE_FENCE_LANG = new Set(["", "text", "plaintext", "markdown", "md"]);

/** Model sometimes emits a lone ``` before **标题** or a table; treat as prose, not a code fence. */
export function removeStrayFenceOpenBeforeMarkdown(md: string): string {
  const parts = md.split(FENCE_SPLIT);
  return parts
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/(^|\n)```\s*\n(?:[ \t]*\n)*(?=\*\*|>|\|)/g, "$1"),
    )
    .join("");
}

/** True when a loose-lang fence body is really Markdown (table / titles + inner ```flow). */
export function fenceBodyLooksLikeEmbeddedMarkdown(body: string): boolean {
  if (/\n```+\s*(?:flow|mermaid|diff|patch)\b/i.test(body)) return true;
  if (/\n~~~+\s*(?:flow|mermaid)\b/i.test(body)) return true;
  const lines = body
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const tableLineCount = lines.filter((l) => isLikelyTableRow(l) || isTableSeparatorLine(l)).length;
  const hasBoldLine = lines.some((l) => /^\*\*[^*]+\*\*$/.test(l));
  if (tableLineCount >= 2 && hasBoldLine) return true;
  if (tableLineCount >= 1 && /\n```+\s*flow\b/i.test(body)) return true;
  return false;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface UnclosedFence {
  index: number;
  pre: string;
  lang: string;
  body: string;
}

/**
 * Last fence opener that has no matching closer (truncated / streaming tail).
 * Fences are walked in order: an opener whose closer exists is skipped, so a closed
 * fence earlier in the document is never mistaken for the trailing one.
 */
function findUnclosedFence(md: string): UnclosedFence | null {
  const openRe = /(^|\n)(```+|~~~+)([^\n]*)\n/g;
  let pos = 0;
  while (pos < md.length) {
    openRe.lastIndex = pos;
    const open = openRe.exec(md);
    if (!open) return null;
    const marker = open[2] ?? "```";
    const bodyStart = open.index + open[0].length;
    const closeRe = new RegExp(`\\n${escapeRe(marker)}(?=\\s*(?:\\n|$))`, "g");
    closeRe.lastIndex = bodyStart;
    const close = closeRe.exec(md);
    if (!close) {
      return {
        index: open.index,
        pre: open[1] ?? "",
        lang: (open[3] ?? "").trim().toLowerCase(),
        body: md.slice(bodyStart),
      };
    }
    pos = close.index + close[0].length;
  }
  return null;
}

/** Unwrap ``` / ~~~ with empty or "text" lang that swallow Markdown + nested rich fences. */
export function unwrapProseMarkdownCodeFences(md: string): string {
  const out = md.replace(
    /(^|\n)(```+|~~~+)([^\n]*)\n([\s\S]*?)\n\2(?=\s*(?:\n|$))/g,
    (full, pre, _marker, info, body) => {
      const lang = (info ?? "").trim().toLowerCase();
      if (!LOOSE_FENCE_LANG.has(lang)) return full;
      if (!fenceBodyLooksLikeEmbeddedMarkdown(body)) return full;
      return `${pre}${String(body).trim()}\n`;
    },
  );

  const trailing = findUnclosedFence(out);
  if (trailing && LOOSE_FENCE_LANG.has(trailing.lang) && fenceBodyLooksLikeEmbeddedMarkdown(trailing.body)) {
    return out.slice(0, trailing.index) + trailing.pre + trailing.body.trim();
  }

  return out;
}

/** Unwrap ``` fences that only contain table rows (model or streaming artefact). */
export function unwrapTableCodeFences(md: string): string {
  let out = md.replace(/(^|\n)(```+|~~~+)[^\n]*\n([\s\S]*?)\n\2(?=\s*(?:\n|$))/g, (_full, pre, _marker, body) => {
    if (!looksLikeMarkdownTableBody(body)) return _full;
    return `${pre}${String(body).trim()}\n`;
  });

  const trailing = findUnclosedFence(out);
  if (trailing) {
    const tableOnly = extractLeadingTableBlock(trailing.body);
    if (tableOnly !== null) {
      const rest = trailing.body.slice(tableOnly.length).replace(/^\s+/, "");
      out =
        out.slice(0, trailing.index) +
        trailing.pre +
        tableOnly.trim() +
        (rest ? `\n\n${rest}` : "");
    }
  }

  return out;
}

/** When a trailing fence mixes table rows + prose, keep only the table prefix. */
function extractLeadingTableBlock(body: string): string | null {
  if (looksLikeMarkdownTableBody(body, 1)) return body;
  const lines = body.split("\n");
  const tableLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") {
      if (tableLines.length > 0) continue;
      continue;
    }
    if (isLikelyTableRow(line) || isTableSeparatorLine(line)) {
      tableLines.push(line);
      continue;
    }
    break;
  }
  if (tableLines.length === 0) return null;
  const block = tableLines.join("\n");
  return looksLikeMarkdownTableBody(block, 1) ? block : null;
}

export interface RepairMarkdownOptions {
  streaming?: boolean;
}

/** Model often emits 2–3 blank lines before a fence; collapse to a single newline (no visual gap). */
/** Only trims 4+ blank lines before a fence down to two blank lines (three `\n`). */
export function collapseBlankLinesBeforeFences(md: string): string {
  return md.replace(/\n(?:[ \t]*\n){3,}(?=```|~~~)/g, "\n\n\n");
}

/**
 * Fixture-style lines like `13. ```diff` (fence marker in the title) → `### 13. diff`.
 * Keeps the real fenced block on the next lines.
 */
export function repairStrayFenceTitleLines(md: string): string {
  return md.replace(/^(\d+\.\s*)`{3,}(\w*)[ \t]*$/gm, (_full, prefix: string, lang: string) => {
    const label = lang ? `${String(prefix).trimEnd()} ${lang}`.trim() : String(prefix).trim();
    return `### ${label}`;
  });
}

/** `**6. ```mermaid …**` → `**6. Mermaid …**` (fence opens on the next line). */
export function repairFenceMarkersInBoldTitles(md: string): string {
  return md.replace(/\*\*(\d+\.\s*)`{3,}([^*]+?)\*\*/g, (_full, prefix: string, rest: string) => {
    const label = rest.replace(/`/g, "").trim();
    return `**${String(prefix).trimEnd()} ${label}**`;
  });
}

/** @deprecated No longer strips blank lines after titles; kept for callers/tests. */
export function tightenGapAfterSectionTitles(md: string): string {
  return md;
}

/** @deprecated use tightenGapAfterSectionTitles */
export function tightenTitleToFenceGap(md: string): string {
  return tightenGapAfterSectionTitles(md);
}

/** Drop lone ``` lines sandwiched between table rows (streaming artefact). */
export function removeOrphanFenceMarkersInsideTables(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```+|~~~+)\s*$/.test(line)) {
      const prev = out[out.length - 1];
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === "") j++;
      const next = lines[j];
      if (prev && isTableRowLine(prev) && next && isTableRowLine(next)) {
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Collapse blank runs in plain text (fences untouched). Models often double-enter after **标题**. */
export function collapseExcessiveBlankLines(md: string): string {
  const parts = md.split(FENCE_SPLIT);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : collapsePlainExcessiveBlankLines(part)))
    .join("");
}

function collapsePlainExcessiveBlankLines(text: string): string {
  // Preserve up to two blank lines (`\n\n\n`); drop only longer runs.
  return text.replace(/\n{4,}/g, "\n\n\n");
}

const TITLE_BODY_NEXT = "(?=-\\s|```|~~~|\\||>)";

/** Ensure exactly one blank line between a title row and list / fence / table / quote. */
export function ensureTitleBodyBlankLine(md: string): string {
  const parts = md.split(FENCE_SPLIT);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      let s = ensurePlainTitleBodyBlankLine(part);
      if (index + 1 < parts.length) {
        s = ensureTitleRowBeforeUpcomingFence(s);
      }
      return s;
    })
    .join("");
}

/** Plain segment ends with `**title**` — next array part is a fenced block. */
function ensureTitleRowBeforeUpcomingFence(text: string): string {
  return text.replace(
    /(\*\*[^*\n]+\*\*|#{1,6}\s[^\n]+)\n(?:[ \t]*\n)*$/,
    "$1\n\n",
  );
}

function ensurePlainTitleBodyBlankLine(text: string): string {
  let s = text;
  s = s.replace(new RegExp(`^(\\*\\*[^*\\n]+\\*\\*)\\n${TITLE_BODY_NEXT}`, "gm"), "$1\n\n");
  s = s.replace(new RegExp(`^(#{1,6}\\s[^\\n]+)\\n${TITLE_BODY_NEXT}`, "gm"), "$1\n\n");
  s = s.replace(
    new RegExp(`^(\\*\\*[^*\\n]+\\*\\*)\\n(?:[ \\t]*\\n){2,}${TITLE_BODY_NEXT}`, "gm"),
    "$1\n\n",
  );
  s = s.replace(
    new RegExp(`^(#{1,6}\\s[^\\n]+)\\n(?:[ \\t]*\\n){2,}${TITLE_BODY_NEXT}`, "gm"),
    "$1\n\n",
  );
  s = s.replace(/^(\*\*[^*\n]+\*\*)\n\n\n+(?=-\s|```|~~~|\||>)/gm, "$1\n\n");
  s = s.replace(/^((?:#{1,6}\s[^\n]+))\n\n\n+(?=-\s|```|~~~|\||>)/gm, "$1\n\n");
  return s;
}

/** Table / fence repairs applied after normalizeAssistantAnswer. */
export function repairMarkdownForRender(md: string, _opts: RepairMarkdownOptions = {}): string {
  if (!md.trim()) return md;
  let s = repairCjkEmphasis(md);
  s = repairFenceMarkersInBoldTitles(s);
  s = repairStrayFenceTitleLines(s);
  s = ensureTitleBodyBlankLine(s);
  s = tightenGapAfterSectionTitles(s);
  s = collapseExcessiveBlankLines(s);
  s = collapseBlankLinesBeforeFences(s);
  s = removeStrayFenceOpenBeforeMarkdown(s);
  s = unwrapTableCodeFences(s);
  s = unwrapProseMarkdownCodeFences(s);
  s = removeOrphanFenceMarkersInsideTables(s);
  s = removeBlankLinesInsideTables(s);
  s = consolidatePipeTables(s);
  s = rejoinDetachedTableRows(s);
  return s;
}
