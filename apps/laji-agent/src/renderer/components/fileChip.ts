// Shared file-row helpers for the commit list and the conflicts panel: porcelain
// status → letter/colour class, per-extension type glyph, and basename/dir split.
// Extracted from CommitTab so ConflictsPanel can render identical rows without a
// circular import (CommitTab already imports ConflictsDialog).

/** Unmerged porcelain codes (UU AA DD AU UA DU UD): contains U, or doubled A/D. */
export function isConflictStatus(status: string): boolean {
  const raw = status.trim();
  return raw.includes("U") || raw === "AA" || raw === "DD";
}

/** Porcelain status → single-letter badge + colour class. */
export function statusLetter(status: string): { letter: string; cls: string } {
  const raw = status.trim();
  if (isConflictStatus(raw)) return { letter: "C", cls: "conflict" };
  if (raw === "" || raw === "??") return { letter: "U", cls: "u" };
  switch (raw.charAt(0)) {
    case "A":
      return { letter: "A", cls: "a" };
    case "D":
      return { letter: "D", cls: "d" };
    case "R":
      return { letter: "R", cls: "r" };
    case "C":
      return { letter: "C", cls: "c" };
    case "U":
      return { letter: "U", cls: "u" };
    default:
      return { letter: "M", cls: "m" };
  }
}

function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const idx = name.lastIndexOf(".");
  return idx <= 0 ? "" : name.slice(idx + 1).toLowerCase();
}

/**
 * File-type glyph + colour per extension — the IDE's file icons, approximated with
 * text glyphs (`M↓` markdown, `</>` xml/html, `{ }` json, `>_` shell…).
 */
const TYPE_STYLES: Record<string, { glyph: string; color: string }> = {
  md: { glyph: "M↓", color: "#519aba" },
  markdown: { glyph: "M↓", color: "#519aba" },
  txt: { glyph: "≡", color: "#9da0a8" },
  log: { glyph: "≡", color: "#9da0a8" },
  java: { glyph: "☕", color: "#b07219" },
  class: { glyph: "☕", color: "#a074c4" },
  jar: { glyph: "☕", color: "#8d6e63" },
  xml: { glyph: "</>", color: "#e37933" },
  html: { glyph: "</>", color: "#e34c26" },
  htm: { glyph: "</>", color: "#e34c26" },
  json: { glyph: "{ }", color: "#cbcb41" },
  yml: { glyph: "⋮", color: "#cb4b16" },
  yaml: { glyph: "⋮", color: "#cb4b16" },
  toml: { glyph: "⋮", color: "#9c4221" },
  ps1: { glyph: ">_", color: "#6970c0" },
  sh: { glyph: ">_", color: "#89e051" },
  bat: { glyph: ">_", color: "#a9a9a9" },
  ts: { glyph: "TS", color: "#3178c6" },
  tsx: { glyph: "TS", color: "#3178c6" },
  js: { glyph: "JS", color: "#c9a227" },
  jsx: { glyph: "JS", color: "#c9a227" },
  mjs: { glyph: "JS", color: "#c9a227" },
  cjs: { glyph: "JS", color: "#c9a227" },
  vue: { glyph: "V", color: "#41b883" },
  rs: { glyph: "RS", color: "#dea584" },
  go: { glyph: "GO", color: "#00add8" },
  py: { glyph: "PY", color: "#3572a5" },
  css: { glyph: "#", color: "#663399" },
  scss: { glyph: "#", color: "#c6538c" },
  less: { glyph: "#", color: "#1d365d" },
  sql: { glyph: "DB", color: "#e38c00" },
  png: { glyph: "▣", color: "#a074c4" },
  jpg: { glyph: "▣", color: "#a074c4" },
  jpeg: { glyph: "▣", color: "#a074c4" },
  gif: { glyph: "▣", color: "#a074c4" },
  webp: { glyph: "▣", color: "#a074c4" },
  ico: { glyph: "▣", color: "#a074c4" },
  svg: { glyph: "◇", color: "#ffb13b" },
  pdf: { glyph: "PDF", color: "#cb3837" },
  zip: { glyph: "▤", color: "#afb42b" },
  lock: { glyph: "🔒", color: "#9da0a8" },
};

export function typeChip(path: string): { glyph: string; color: string } {
  const ext = extOf(path);
  const known = TYPE_STYLES[ext];
  if (known !== undefined) return known;
  if (ext === "") return { glyph: "•", color: "#9da0a8" };
  return { glyph: ext.slice(0, 4).toUpperCase(), color: "#9da0a8" };
}

/** Basename + directory part of a slash path (the row shows name, then dir in grey). */
export function splitPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return { name: path, dir: "" };
  return { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}
