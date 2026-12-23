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

/**
 * Highlight output is pure in (language, theme, code) but every parent commit re-asks for it:
 * a streamed message re-renders its fences on each delta. Cache the result by content so an
 * unchanged fence costs a map lookup instead of a full Shiki pass, and collapse concurrent
 * requests for the same fence onto one job.
 *
 * Keys hold the code itself, so the cache is bounded by total characters, oldest evicted first.
 */
const HIGHLIGHT_CACHE_MAX_CHARS = 4_000_000;
const highlightCache = new Map<string, string | null>();
const highlightInflight = new Map<string, Promise<string | null>>();
let highlightCacheChars = 0;

function rememberHighlight(key: string, html: string | null): void {
  if (highlightCache.has(key)) return;
  highlightCache.set(key, html);
  highlightCacheChars += key.length + (html?.length ?? 0);
  while (highlightCacheChars > HIGHLIGHT_CACHE_MAX_CHARS && highlightCache.size > 1) {
    const oldest = highlightCache.keys().next().value;
    if (oldest === undefined) break;
    const dropped = highlightCache.get(oldest) ?? null;
    highlightCache.delete(oldest);
    highlightCacheChars -= oldest.length + (dropped?.length ?? 0);
  }
}

async function runHighlight(code: string, lang: string, dark: boolean): Promise<string | null> {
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

/** Inner HTML of the Shiki `<code>` (line spans only). Caller paints the gray box. */
export async function highlightCodeInner(code: string, language: string, dark: boolean): Promise<string | null> {
  const lang = shikiLangId(language);
  if (!lang) return null;
  const key = `${lang}\u0000${dark ? "d" : "l"}\u0000${code}`;
  if (highlightCache.has(key)) {
    const hit = highlightCache.get(key) ?? null;
    // Re-insert so the LRU order reflects the hit, not the creation order.
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }
  const running = highlightInflight.get(key);
  if (running) return running;
  const job = runHighlight(code, lang, dark).then(
    (html) => {
      highlightInflight.delete(key);
      rememberHighlight(key, html);
      return html;
    },
    (error) => {
      highlightInflight.delete(key);
      throw error;
    },
  );
  highlightInflight.set(key, job);
  return job;
}
