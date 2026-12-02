/** Post-process Markdown HTML: turn a file chip's label into a file-type badge plus a
 *  dim directory and a bold file name, so a stack of similar paths reads at a glance
 *  and the reference is recognisable without hovering (VS Code chat reference).
 *  Mirrors the prototype (docs/prototypes/harness-conclusion-file-links-v2.html). */

import { fileIconKindFromPath, fileIconLabel } from "./file-icon-kind";

/** `<a … class="… md-file-link …" …>label</a>` — attribute order is not assumed. */
const FILE_ANCHOR_RE = /<a\b([^>]*\bclass="[^"]*\bmd-file-link\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
const DATA_PATH_RE = /\bdata-file-path="([^"]*)"/i;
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
  // Markdown escapes double the separators of Windows paths; collapse them back so
  // the chip reads `D:\soft\.jdks\bin\java.exe` instead of `D:\\soft\\…`.
  const label = bare.replace(/\\\\/g, "\\").trim();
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

/** Style file chips: file-type badge + dim directory prefix + bold name, keeping the full
 *  path in the link title. The badge is derived from `data-file-path`, so a label shortened
 *  to its distinguishing tail still gets the right file type. */
export function enhanceMarkdownFileChips(html: string): string {
  if (!html.includes("md-file-link")) return html;
  return html.replace(FILE_ANCHOR_RE, (full, attrs: string, inner: string) => {
    const label = plainLabel(inner);
    if (label === null) return full;
    const { dir, name } = splitLabel(label);
    if (!name) return full;
    const pathAttr = attrs.match(DATA_PATH_RE)?.[1];
    const kind = fileIconKindFromPath(pathAttr ? unescapeAttr(pathAttr) : label);
    const icon =
      `<span class="md-file-icon rc-file-icon rc-file-icon--${kind}" aria-hidden="true">` +
      `${escapeText(fileIconLabel(kind))}</span>`;
    const dirHtml = dir ? `<span class="md-file-dir">${dir}</span>` : "";
    return `<a${attrs}>${icon}${dirHtml}<span class="md-file-name">${name}</span></a>`;
  });
}
