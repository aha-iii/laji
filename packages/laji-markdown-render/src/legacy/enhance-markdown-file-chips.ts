/** Render file references with a badge and a compact label. Pending references
 *  retain directory text until the host confirms that they can be opened. */

import { fileIconKindFromPath, fileIconLabel } from "./file-icon-kind";

/** `<a … class="… md-file-link …" …>label</a>` — attribute order is not assumed. */
const FILE_ANCHOR_RE = /<a\b([^>]*\bclass="[^"]*\bmd-file-link\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
const DATA_PATH_RE = /\bdata-file-path="([^"]*)"/i;
const DATA_LINE_RE = /\bdata-file-line="(\d+)"/i;
const DATA_END_LINE_RE = /\bdata-file-end-line="(\d+)"/i;
/** Replies sometimes repeat the target's line or range at the end of the label. */
const LINE_LABEL_SUFFIX_RE = /\s*[(（]?\s*(?:\blines?\s+|第\s*)(\d+)(?:\s*[-–—]\s*(\d+))?\s*(?:行\s*)?[)）]?$/i;
/** Label wrapped in an inline code span: unwrap it, the chip itself is the surface. */
const CODE_ONLY_RE = /^\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*$/i;

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Labels carrying inline HTML (bold, nested links) are left untouched. */
function plainLabel(inner: string): string | null {
  const bare = inner.match(CODE_ONLY_RE)?.[1] ?? inner;
  if (bare.includes("<")) return null;
  // Legacy labels can contain doubled separators. Keep the leading pair on UNC paths.
  const label = bare.trim().replace(/(^\\\\)|\\\\/g, (_match, unc) => unc ?? "\\");
  return label.length > 0 ? label : null;
}

function splitLabel(label: string): { dir: string; name: string } {
  const at = Math.max(label.lastIndexOf("/"), label.lastIndexOf("\\"));
  if (at < 0 || at === label.length - 1) return { dir: "", name: label };
  return { dir: label.slice(0, at + 1), name: label.slice(at + 1) };
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fileLabelHtml(label: string, path: string): string {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/^(?:…|\.)\//, "");
  const labelPath = normalize(unescapeAttr(label));
  const targetPath = normalize(path);
  // Preserve authored labels like "Read/write behavior" on source citations.
  const { dir, name } = labelPath === targetPath || targetPath.endsWith(`/${labelPath}`)
    ? splitLabel(label)
    : { dir: "", name: label };
  const directory = dir ? `<span class="md-file-dir">${dir}</span>` : "";
  return `${directory}<span class="md-file-name">${name}</span>`;
}

export function enhanceMarkdownFileChips(
  html: string,
  formatLines = (line: number, endLine?: number) => endLine ? `lines ${line}–${endLine}` : `line ${line}`,
  enableFileLinks = true,
): string {
  if (!html.includes("md-file-link")) return html;
  return html.replace(FILE_ANCHOR_RE, (_anchor, attrs: string, inner: string) => {
    if (!enableFileLinks) {
      attrs = attrs.replace(/ href="#"/, "").replace(/\bmd-file-link(?=[" ])/i, "md-file-reference");
    }
    const label = plainLabel(inner);
    const pathAttr = attrs.match(DATA_PATH_RE)?.[1];
    const path = pathAttr ? unescapeAttr(pathAttr) : "";
    const kind = fileIconKindFromPath(path || label || "");
    const icon =
      `<span class="md-file-icon rc-file-icon rc-file-icon--${kind}" aria-hidden="true">` +
      `${escapeText(fileIconLabel(kind))}</span>`;
    const line = Number(attrs.match(DATA_LINE_RE)?.[1]);
    if (line > 0) {
      const endLine = Number(attrs.match(DATA_END_LINE_RE)?.[1]) || undefined;
      const location = escapeText(formatLines(line, endLine));
      const labelText = label ?? inner;
      const name = labelText.replace(LINE_LABEL_SUFFIX_RE, (suffix, start: string, end: string | undefined) =>
        Number(start) === line && (end ? Number(end) : undefined) === endLine ? "" : suffix,
      );
      return `<a${attrs}>${icon}${fileLabelHtml(name || labelText, path)} <span class="md-file-lines">(${location})</span></a>`;
    }
    if (label === null) return `<a${attrs}>${inner}</a>`;
    return `<a${attrs}>${icon}${fileLabelHtml(label, path)}</a>`;
  });
}
