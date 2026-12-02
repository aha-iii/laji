/** File-type badge for code block headers (VS Code–style colours). */

export type FileIconKind =
  | "java"
  | "json"
  | "yaml"
  | "rs"
  | "toml"
  | "go"
  | "py"
  | "ts"
  | "sh"
  | "c"
  | "cpp"
  | "cs"
  | "lua"
  | "ini"
  | "md"
  | "html"
  | "css"
  | "img"
  | "txt"
  | "pdf"
  | "xml"
  | "sql"
  | "exe"
  | "zip"
  | "generic";

const EXT_MAP: Record<string, FileIconKind> = {
  java: "java",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  rs: "rs",
  toml: "toml",
  go: "go",
  py: "py",
  ts: "ts",
  tsx: "ts",
  js: "ts",
  jsx: "ts",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  console: "sh",
  c: "c",
  h: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  csharp: "cs",
  cs: "cs",
  "c#": "cs",
  lua: "lua",
  ini: "ini",
  config: "ini",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  md: "md",
  markdown: "md",
  mdx: "md",
  html: "html",
  htm: "html",
  vue: "html",
  css: "css",
  scss: "css",
  less: "css",
  png: "img",
  jpg: "img",
  jpeg: "img",
  gif: "img",
  webp: "img",
  ico: "img",
  bmp: "img",
  svg: "img",
  txt: "txt",
  text: "txt",
  log: "txt",
  pdf: "pdf",
  xml: "xml",
  sql: "sql",
  exe: "exe",
  dll: "exe",
  zip: "zip",
  gz: "zip",
  tar: "zip",
  "7z": "zip",
};

const LABELS: Record<FileIconKind, string> = {
  java: "J",
  json: "{}",
  yaml: "Y",
  rs: "Rs",
  toml: "T",
  go: "Go",
  py: "Py",
  ts: "Ts",
  sh: "$",
  c: "C",
  cpp: "C++",
  cs: "C#",
  lua: "Lua",
  ini: "cfg",
  md: "M",
  html: "<>",
  css: "#",
  img: "Im",
  txt: "T",
  pdf: "P",
  xml: "<>",
  sql: "S",
  exe: "Ex",
  zip: "Zp",
  generic: "·",
};

export function fileIconKindFromPath(path: string): FileIconKind {
  const name = path.split(/[/\\]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  return EXT_MAP[ext] ?? "generic";
}

export function fileIconKindFromLanguage(lang: string): FileIconKind {
  const tag = lang.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return EXT_MAP[tag] ?? "generic";
}

export function fileIconLabel(kind: FileIconKind): string {
  return LABELS[kind];
}
