/**
 * 附件 chip 的文件类型。
 *
 * 以前所有非图片附件都画同一个回形针，xlsx / zip / md 长得一模一样，扫一眼分不出是什么。
 * 这里只做「按扩展名归类」，渲染层用它选徽标文字与配色（`FileTypeBadge`）。
 */
export type FileKind =
  | "sheet"
  | "doc"
  | "pdf"
  | "archive"
  | "markdown"
  | "text"
  | "code"
  | "data"
  | "image"
  | "file";

const KIND_BY_EXT: Readonly<Record<string, FileKind>> = {
  xlsx: "sheet",
  xls: "sheet",
  xlsm: "sheet",
  csv: "sheet",
  tsv: "sheet",
  ods: "sheet",
  doc: "doc",
  docx: "doc",
  odt: "doc",
  rtf: "doc",
  pages: "doc",
  pdf: "pdf",
  zip: "archive",
  rar: "archive",
  "7z": "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  bz2: "archive",
  xz: "archive",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  txt: "text",
  text: "text",
  log: "text",
  json: "data",
  jsonc: "data",
  yaml: "data",
  yml: "data",
  toml: "data",
  xml: "data",
  ini: "data",
  parquet: "data",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  svg: "image",
};

const CODE_EXTS: ReadonlySet<string> = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "swift",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "cmd",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "vue",
  "svelte",
  "lua",
  "r",
  "jl",
  "dart",
  "sql",
  "proto",
  "gradle",
]);

/** 小写扩展名（不含点）；`.env` 这类点开头文件返回 `""`。 */
export function fileExtension(path: string): string {
  const base = fileBasename(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function fileKindOf(path: string): FileKind {
  const ext = fileExtension(path);
  if (ext === "") return "file";
  return KIND_BY_EXT[ext] ?? (CODE_EXTS.has(ext) ? "code" : "file");
}

/** 徽标文字：扩展名大写（最长 4 字符）；无扩展名时退回文件名本身。 */
export function fileKindBadge(path: string): string {
  const ext = fileExtension(path);
  if (ext !== "") return ext.toUpperCase().slice(0, 4);
  const base = fileBasename(path);
  if (base.startsWith(".") && base.length > 1) return base.slice(1, 5).toUpperCase();
  return "FILE";
}

function fileBasename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}
