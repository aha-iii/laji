/** Parse fenced code language tag `startLine:endLine:filepath` for workspace citations. */

export interface CitationFence {
  startLine: number;
  endLine: number;
  filePath: string;
}

const CITATION_LANG = /^(\d+):(\d+):(.+)$/;

export function parseCitationLang(lang: string): CitationFence | null {
  const m = lang.trim().match(CITATION_LANG);
  if (!m) return null;
  const startLine = Number.parseInt(m[1]!, 10);
  const endLine = Number.parseInt(m[2]!, 10);
  const filePath = m[3]!.trim();
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || filePath === "") return null;
  return { startLine, endLine, filePath };
}

export function basename(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] ?? path;
}

/** Map file extension to highlight.js language id. */
export function languageFromPath(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const map: Record<string, string> = {
    rs: "rust",
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    py: "python",
    go: "go",
    java: "java",
    sql: "sql",
    yaml: "yaml",
    yml: "yaml",
    md: "markdown",
    json: "json",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    toml: "ini",
    html: "xml",
    xml: "xml",
  };
  return map[ext] ?? (ext || "text");
}
