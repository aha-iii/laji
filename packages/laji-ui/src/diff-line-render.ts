import { escapeHtml, highlightCode } from "./code-highlight";
import type { FileDiffDisplayLine } from "./file-change-preview";

function hasWordHighlights(line: FileDiffDisplayLine): boolean {
  return line.segments?.some((s) => s.highlight) === true;
}

/**
 * Word-level diff lines: syntax-highlight unchanged tokens; changed tokens stay plain
 * text inside `.file-diff-chg` so VS Code diffEditor.*TextBackground reads clearly.
 */
function renderSegmentHtml(text: string, lang: string, wordHighlight: boolean): string {
  if (wordHighlight) {
    return `<span class="file-diff-chg">${escapeHtml(text)}</span>`;
  }
  return highlightCode(text, lang);
}

/** Render one diff line with syntax highlight; paired −/+ lines get word-level `.file-diff-chg` spans. */
export function renderDiffLineHtml(line: FileDiffDisplayLine, lang: string): string {
  if (!hasWordHighlights(line) || !line.segments) {
    return highlightCode(line.text, lang);
  }

  return line.segments.map((s) => renderSegmentHtml(s.text, lang, s.highlight)).join("");
}
