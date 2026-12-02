import {
  applyWordHighlightsToLines,
  type WordDiffDisplayLine,
  type WordDiffSegment,
} from "@laji/client-core/shared/word-diff";

import { escapeHtml } from "./pipeline";

function parseDiffFenceLines(text: string): WordDiffDisplayLine[] {
  const normalized = text.replace(/\r\n/g, "\n");
  return normalized.split("\n").map((line) => {
    if (line.startsWith("+")) return { kind: "add", text: line.slice(1) };
    if (line.startsWith("-")) return { kind: "del", text: line.slice(1) };
    return { kind: "context", text: line };
  });
}

function segmentsToHtml(segments: WordDiffSegment[]): string {
  return segments
    .map((s) =>
      s.highlight ? `<span class="md-diff-chg">${escapeHtml(s.text)}</span>` : escapeHtml(s.text),
    )
    .join("");
}

function renderDiffFenceLine(line: WordDiffDisplayLine): string {
  if (line.kind === "context") {
    return `<span class="hljs-meta">${escapeHtml(line.text)}</span>`;
  }
  const cls = line.kind === "del" ? "hljs-deletion" : "hljs-addition";
  const sign = line.kind === "del" ? "-" : "+";
  const inner = line.segments?.length ? segmentsToHtml(line.segments) : escapeHtml(line.text);
  return `<span class="${cls}">${sign}${inner}</span>`;
}

/** Cursor-style ```diff fences: full-width add/del rows + word-level `.md-diff-chg` on paired lines. */
export function renderDiffFenceHtml(text: string): string {
  const lines = applyWordHighlightsToLines(parseDiffFenceLines(text));
  return lines.map(renderDiffFenceLine).join("");
}
