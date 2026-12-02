import { createHighlighter, type Highlighter } from "shiki";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

/** Fence language tag → Shiki grammar id. Unlisted tags stay plain text. */
const SHIKI_LANG: Record<string, string> = {
  bash: "bash",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  console: "bash",
  json: "json",
  java: "java",
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  python: "python",
  py: "python",
  rust: "rust",
  rs: "rust",
  go: "go",
  c: "c",
  h: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  csharp: "csharp",
  cs: "csharp",
  "c#": "csharp",
  lua: "lua",
  css: "css",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  xml: "xml",
  html: "xml",
  markdown: "markdown",
  md: "markdown",
  ini: "ini",
  config: "ini",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  toml: "toml",
};

const LOAD_LANGS = [...new Set(Object.values(SHIKI_LANG))];

let highlighterPromise: Promise<Highlighter> | null = null;

function highlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: ["light-plus", "dark-plus"],
      langs: LOAD_LANGS,
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

export function shikiLangId(language: string): string | null {
  const tag = language.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return SHIKI_LANG[tag] ?? null;
}

/** Inner HTML of the Shiki `<code>` (line spans only). Caller paints the gray box. */
export async function highlightCodeInner(code: string, language: string, dark: boolean): Promise<string | null> {
  const lang = shikiLangId(language);
  if (!lang) return null;
  const hl = await highlighter();
  const html = hl.codeToHtml(code, {
    lang,
    theme: dark ? "dark-plus" : "light-plus",
  });
  const open = html.indexOf("<code");
  const start = open >= 0 ? html.indexOf(">", open) : -1;
  const end = html.lastIndexOf("</code>");
  if (start < 0 || end < 0) return null;
  return html.slice(start + 1, end);
}
