/** Protocol prefix for filesystem paths embedded in markdown link targets. */
export const MD_FILE_PROTOCOL = "md-file:";

/**
 * Windows absolute: D:\foo\bar.png or D:/foo/bar.png
 * Full-width CJK punctuation（）：；，｜ is excluded too — Chinese prose loves
 * `D:\$RECYCLE.BIN（回收站）`, and without this the annotation is swallowed
 * into the link label and href.
 */
const RE_WIN = /^[A-Za-z]:[\\/](?:[^\\/\s<>:"|?*[\]()`,;（）：；，｜]+[\\/])*[^\\/\s<>:"|?*[\]()`,;（）：；，｜]+/;

/** Unix absolute with at least two segments: /mnt/d/workspace/file.png */
const RE_UNIX = /^\/(?:[\w.-]+\/)+[\w.-]+/;

/** Workspace-relative with extension: .laji/foo.png or Nerve-agent/apps/x.ts */
const RE_REL = /^(?:\.[\w.-]+|[\w.-]+)(?:[\\/][\w.-]+)+\.[\w.-]+/;

/** Bare filename shape: `App.tsx`, `.eslintrc.json`, `a.md`. */
const RE_FILE_NAME = /^[\w.-]+\.[A-Za-z]\w{0,9}$/;

/**
 * Single-segment inline code only counts as a file when the extension is a real
 * one: `App.tsx` → link, `Math.max` / `Array.from` → stays code.
 */
const FILE_EXTENSIONS = new Set([
  "astro", "bash", "bat", "c", "cc", "cfg", "cmd", "conf", "cpp", "cs", "css", "csv", "cxx",
  "dll", "docx", "env", "exe", "gif", "go", "gradle", "gz", "h", "hpp", "htm", "html", "ico",
  "ini", "jar", "java", "jpeg", "jpg", "js", "json", "jsonc", "jsx", "kt", "kts", "less", "lock",
  "log", "lua", "md", "mdx", "mjs", "cjs", "pdf", "php", "plist", "png", "properties", "proto",
  "ps1", "py", "rb", "rs", "sass", "scss", "sh", "sql", "svelte", "svg", "swift", "tar", "toml",
  "tpl", "tmpl", "ts", "tsv", "tsx", "txt", "vue", "webp", "xlsx", "xml", "yaml", "yml", "zip",
  "zsh", "pptx",
]);

const PATH_MATCHERS = [RE_WIN, RE_UNIX, RE_REL] as const;

/** True when href looks like a local filesystem path (not http(s)). */
export function looksLikeFilePath(href: string): boolean {
  const s = href.trim();
  if (!s || /^https?:\/\//i.test(s) || /^mailto:/i.test(s)) return false;
  if (s.startsWith(MD_FILE_PROTOCOL) || /^file:\/\//i.test(s)) return true;
  return tryMatchPath(s, 0) !== null;
}

/** Decode md-file:, file://, or raw path href into a filesystem path. */
export function decodeFileLinkHref(href: string): string | null {
  const raw = href.trim().replace(RE_HREF_LINE_RANGE, "");
  if (!raw) return null;
  if (raw.startsWith(MD_FILE_PROTOCOL)) {
    try {
      return decodeURIComponent(raw.slice(MD_FILE_PROTOCOL.length));
    } catch {
      return raw.slice(MD_FILE_PROTOCOL.length);
    }
  }
  if (/^file:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      let p = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      return p;
    } catch {
      return null;
    }
  }
  if (looksLikeFilePath(raw)) return raw;
  return null;
}

/** `#L12` / `#L12-L34` carried in an md-file href. */
const RE_HREF_LINE_RANGE = /#L(\d{1,6})(?:-L(\d{1,6}))?$/;

/** Line (or line range) attached to a file link target — 1-based, optional. */
export interface FileLinkLines {
  line?: number;
  endLine?: number;
}

/** Line range encoded in `md-file:…` hrefs; empty when the target has no `#L…` tail. */
export function decodeFileLinkLines(href: string): FileLinkLines {
  const m = href.trim().match(RE_HREF_LINE_RANGE);
  if (!m) return {};
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : undefined;
  if (!Number.isFinite(line) || line <= 0) return {};
  return endLine && endLine > line ? { line, endLine } : { line };
}

/** Trailing `:12` / `:12-34` / `:12:5` reference the model appends to a path. */
const RE_TEXT_LINE_SUFFIX = /^:(\d{1,6})(?:\s*[-–]\s*(\d{1,6}))?(?::\d{1,4})?/;

/**
 * Split `src/Foo.ts:12-34` into the path and its line range. The reference only
 * counts when what precedes it is a real path — `12:30` or `a:1` stay untouched.
 */
export function splitPathLineSuffix(token: string): { path: string; suffix: string } & FileLinkLines {
  const m = token.match(/\s*:(\d{1,6})(?:\s*[-–]\s*(\d{1,6}))?(?::\d{1,4})?$/);
  if (!m || m.index === undefined) return { path: token, suffix: "" };
  const path = token.slice(0, m.index);
  if (!isWholePathToken(path)) return { path: token, suffix: "" };
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : undefined;
  if (!Number.isFinite(line) || line <= 0) return { path: token, suffix: "" };
  const lines: FileLinkLines = endLine && endLine > line ? { line, endLine } : { line };
  return { path, suffix: token.slice(m.index), ...lines };
}

function tryMatchPath(text: string, index: number): { value: string; length: number } | null {
  const slice = text.slice(index);
  for (const re of PATH_MATCHERS) {
    const m = slice.match(re);
    if (m?.[0]) return { value: m[0], length: m[0].length };
  }
  return null;
}

/**
 * Only *files* become links. A path whose last segment lacks a known file
 * extension is a directory — linkifying it produces a dead chip (the click
 * handler opens files in an editor), so directories stay plain text.
 * A leading dot (`D:\soft\.maven`) is a hidden directory, not an extension.
 */
function lastSegmentIsFile(path: string): boolean {
  const segs = segmentsOf(path);
  const name = segs[segs.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** tryMatchPath narrowed to files; used everywhere linkification is decided. */
function tryMatchFilePath(text: string, index: number): { value: string; length: number } | null {
  const matched = tryMatchPath(text, index);
  if (!matched || !lastSegmentIsFile(matched.value)) return null;
  return matched;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function segmentsOf(path: string): string[] {
  return normalizePath(path)
    .split("/")
    .filter((s) => s.length > 0);
}

function tailOf(segs: readonly string[], keep: number): string {
  return segs.slice(segs.length - keep).join("/");
}

/**
 * True when the *whole* token reads as a file path. Used on inline code, where
 * the span is a single unit: `src/Foo.java` yes, `npm run build` no.
 * Multi-segment paths must end in a known file extension — `D:\Ollama` is a
 * directory and stays inline code.
 */
export function isWholePathToken(token: string): boolean {
  const s = token.trim();
  if (!s || s.length > 320 || /\s/.test(s)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false;
  const matched = tryMatchPath(s, 0);
  if (matched && matched.length === s.length) return lastSegmentIsFile(s);
  if (s.includes("/") || s.includes("\\")) return false;
  if (!RE_FILE_NAME.test(s)) return false;
  const dot = s.lastIndexOf(".");
  return FILE_EXTENSIONS.has(s.slice(dot + 1).toLowerCase());
}

/** Split markdown into prose / inline-code spans (`code` entries keep no backticks). */
function splitCodeSpans(text: string): { text: string; code: boolean }[] {
  const out: { text: string; code: boolean }[] = [];
  for (const part of text.split(/(`[^`]*`)/g)) {
    if (part === "") continue;
    const isCode = part.length >= 2 && part.startsWith("`") && part.endsWith("`");
    out.push(isCode ? { text: part.slice(1, -1), code: true } : { text: part, code: false });
  }
  return out;
}

/** Bare paths sitting in prose (skips markdown link labels and link URLs). */
function scanPlainCandidates(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  let squareDepth = 0;
  let inLinkUrl = false;

  while (i < text.length) {
    const ch = text[i]!;

    if (!inLinkUrl && ch === "[") {
      squareDepth++;
      i++;
      continue;
    }
    if (!inLinkUrl && ch === "]" && squareDepth > 0) {
      squareDepth--;
      i++;
      if (text[i] === "(") {
        inLinkUrl = true;
        i++;
      }
      continue;
    }
    if (inLinkUrl) {
      i++;
      if (ch === ")") inLinkUrl = false;
      continue;
    }
    if (squareDepth === 0) {
      const matched = tryMatchFilePath(text, i);
      if (matched) {
        out.push(matched.value);
        i += matched.length;
        continue;
      }
    }
    i++;
  }

  return out;
}

/** Distinct file paths in a markdown chunk (prose + inline code), in document order. */
export function collectFilePaths(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of splitCodeSpans(text)) {
    const found = part.code
      ? isWholePathToken(splitPathLineSuffix(part.text.trim()).path)
        ? [splitPathLineSuffix(part.text.trim()).path]
        : []
      : scanPlainCandidates(part.text);
    for (const p of found) {
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

interface PathInfo {
  path: string;
  segs: string[];
  name: string;
}

function toPathInfo(path: string): PathInfo {
  const segs = segmentsOf(path);
  return { path, segs, name: segs[segs.length - 1] ?? path };
}

/** Shared trailing directory depth, ignoring the file name. */
function sharedTrailingDirs(a: PathInfo, b: PathInfo): number {
  const da = a.segs.slice(0, -1);
  const db = b.segs.slice(0, -1);
  let n = 0;
  while (n < da.length && n < db.length && da[da.length - 1 - n] === db[db.length - 1 - n]) n++;
  return n;
}

/**
 * Siblings are paths a reader would see side by side: same file name, or sitting
 * in the same directory branch (two shared trailing directories). A lone path
 * next to an unrelated one is not a sibling and is never shortened.
 */
function isSibling(a: PathInfo, b: PathInfo): boolean {
  if (a.name === b.name) return true;
  return sharedTrailingDirs(a, b) >= 2;
}

/** Smallest tail length that no sibling shares; `segs.length` means "no shortening". */
function minimalKeep(info: PathInfo, siblings: readonly PathInfo[]): number {
  for (let keep = 1; keep < info.segs.length; keep++) {
    const tail = tailOf(info.segs, keep);
    if (!siblings.some((s) => tailOf(s.segs, keep) === tail)) return keep;
  }
  return info.segs.length;
}

/**
 * Display label for every path in one chunk: a sibling cluster collapses its
 * shared prefix (marked `…/`) and all members keep the *same* depth, so a stack
 * of similar paths reads as a set instead of ragged stubs. The full path stays in
 * the link title, so hover still reveals it.
 */
export function filePathDisplayMap(all: readonly string[]): Map<string, string> {
  const display = new Map<string, string>();
  const infos = all.map(toPathInfo);
  if (infos.length < 2) {
    for (const info of infos) display.set(info.path, info.path);
    return display;
  }

  const siblingsOf = new Map<PathInfo, PathInfo[]>();
  for (const info of infos) {
    siblingsOf.set(info, infos.filter((o) => o !== info && isSibling(info, o)));
  }

  for (const info of infos) {
    const siblings = siblingsOf.get(info) ?? [];
    if (siblings.length === 0) {
      display.set(info.path, info.path);
      continue;
    }
    // Uniform depth: the deepest requirement inside this sibling cluster.
    const depth = siblings.reduce(
      (max, s) => Math.max(max, minimalKeep(s, siblingsOf.get(s) ?? [])),
      minimalKeep(info, siblings),
    );
    display.set(info.path, depth >= info.segs.length ? info.path : `…/${tailOf(info.segs, depth)}`);
  }
  return display;
}

/** Shortest display form for one path given its chunk; `hidden` = collapsed segments. */
export function shortenFilePath(
  path: string,
  all: readonly string[],
): { display: string; hidden: number } {
  const display = filePathDisplayMap(all).get(path) ?? path;
  if (display === path) return { display: path, hidden: 0 };
  const hidden = segmentsOf(path).length - segmentsOf(display.replace(/^…\//, "")).length;
  return { display, hidden };
}

/**
 * Labels go straight into markdown link text, and the pipeline's custom `link`
 * renderer emits them verbatim — so Windows path separators must be escaped here
 * or `\.` would swallow the backslash and the chip would show a mangled path.
 */
function escapeLinkLabel(label: string): string {
  return label.replace(/\\/g, "\\\\");
}

function titleSuffix(label: string, path: string): string {
  if (label === path) return "";
  return ` "${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function toMdFileMarkdown(path: string, label: string, lines: FileLinkLines = {}): string {
  const hash = lines.line ? `#L${lines.line}${lines.endLine ? `-L${lines.endLine}` : ""}` : "";
  const shown = label + (lines.line ? `:${lines.line}${lines.endLine ? `-${lines.endLine}` : ""}` : "");
  // With a line ref the visible label carries `:12-34`; keep the bare path in the title
  // so the chip tooltip (title ?? path) and the href consumer both see the clean path.
  const bareTitle = ` "${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const title = label === path && !lines.line ? "" : titleSuffix(label, path) || bareTitle;
  return `[${escapeLinkLabel(shown)}](${MD_FILE_PROTOCOL}${encodeURIComponent(path)}${hash}${title})`;
}

/** `:12` / `:12-34` written right after a matched path in prose. */
function lineSuffixAt(text: string, from: number): { text: string; lines: FileLinkLines } {
  const m = text.slice(from).match(RE_TEXT_LINE_SUFFIX);
  if (!m) return { text: "", lines: {} };
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : undefined;
  if (!Number.isFinite(line) || line <= 0) return { text: "", lines: {} };
  return { text: m[0], lines: endLine && endLine > line ? { line, endLine } : { line } };
}

/** Linkify bare paths in prose; a lone path keeps label === path (unchanged contract). */
function linkifyPlain(text: string, display: Map<string, string>): string {
  let out = "";
  let i = 0;
  let squareDepth = 0;
  let inLinkUrl = false;

  while (i < text.length) {
    const ch = text[i]!;

    if (!inLinkUrl && ch === "[") {
      squareDepth++;
      out += ch;
      i++;
      continue;
    }
    if (!inLinkUrl && ch === "]" && squareDepth > 0) {
      squareDepth--;
      out += ch;
      i++;
      if (text[i] === "(") {
        inLinkUrl = true;
        out += "(";
        i++;
      }
      continue;
    }
    if (inLinkUrl) {
      out += ch;
      i++;
      if (ch === ")") inLinkUrl = false;
      continue;
    }
    if (squareDepth === 0) {
      const matched = tryMatchFilePath(text, i);
      if (matched) {
        const suffix = lineSuffixAt(text, i + matched.length);
        out += toMdFileMarkdown(matched.value, display.get(matched.value) ?? matched.value, suffix.lines);
        i += matched.length + suffix.text.length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Inline code holding a whole path becomes a clickable file link. The label is
 * plain text on purpose: the pipeline's custom `link` renderer emits the label
 * verbatim, so inline markdown (`` ` ``) inside it would show as literal
 * backticks. The chip look comes from `.md a.md-file-link` instead.
 */
function linkifyCodeSpan(raw: string, display: Map<string, string>): string {
  const token = raw.trim();
  const split = splitPathLineSuffix(token);
  if (!isWholePathToken(split.path)) return `\`${raw}\``;
  const label = display.get(split.path) ?? split.path;
  return toMdFileMarkdown(split.path, label, split);
}

/** ATX heading line (`#`…`######`). Headings never get path linkified — a chip
 *  inside a title reads as a broken heading (files stay plain/code there). */
const RE_ATX_HEADING = /^[ \t]{0,3}#{1,6}(?:\s|$)/;

/**
 * Turn filesystem paths in prose / tables / inline code into markdown file links,
 * shortening sibling paths to their distinguishing tail. Heading lines are
 * exempt: a file chip inside a heading destroys the title's visual hierarchy.
 */
export function linkifyFilePaths(text: string): string {
  if (!text) return text;
  const display = filePathDisplayMap(collectFilePaths(text));
  return text
    .split("\n")
    .map((line) => {
      if (RE_ATX_HEADING.test(line)) return line;
      return splitCodeSpans(line)
        .map((part) => (part.code ? linkifyCodeSpan(part.text, display) : linkifyPlain(part.text, display)))
        .join("");
    })
    .join("\n");
}
