// Shared highlight.js registration for inline code / diff previews (Markdown uses the same set).

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import java from "highlight.js/lib/languages/java";
import yaml from "highlight.js/lib/languages/yaml";

const LANGUAGES: Record<string, Parameters<typeof hljs.registerLanguage>[1]> = {
  bash,
  sh: bash,
  zsh: bash,
  shell,
  console: shell,
  go,
  javascript,
  js: javascript,
  jsx: javascript,
  json,
  java,
  python,
  py: python,
  rust,
  rs: rust,
  sql,
  typescript,
  ts: typescript,
  tsx: typescript,
  yaml,
  yml: yaml,
};

let registered = false;

function ensureRegistered(): void {
  if (registered) return;
  for (const [name, def] of Object.entries(LANGUAGES)) {
    hljs.registerLanguage(name, def);
  }
  registered = true;
}

export function languageFromPath(path: string): string {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  const map: Record<string, string> = {
    rs: "rust",
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    py: "python",
    go: "go",
    json: "json",
    java: "java",
    yaml: "yaml",
    yml: "yaml",
    sh: "bash",
    bash: "bash",
    sql: "sql",
  };
  return map[ext] ?? ext;
}

/** Escape then highlight; returns HTML safe for `dangerouslySetInnerHTML` inside `<code>`. */
export function highlightCode(text: string, language: string): string {
  ensureRegistered();
  const lang = language.trim().toLowerCase();
  if (lang !== "" && hljs.getLanguage(lang) !== undefined) {
    return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  }
  return escapeHtml(text);
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
