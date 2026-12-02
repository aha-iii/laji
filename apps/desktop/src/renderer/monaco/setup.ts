// Monaco is bundled from the local `monaco-editor` ESM sources (no CDN loader).
// Import specifiers follow the package's exports map (`monaco-editor/*` →
// `esm/vs/*.js`). Only what the desktop panel needs is pulled in: the standalone
// editor API, the diff editor, a few editor features and the tokenizers for the
// languages in this repository. The JSON language service is bundled too (the
// `json` language has no tokenizer under `languages/definitions`), together with
// its worker for diagnostics; the panel is otherwise a read-only viewer, so the
// base editor worker (diff computation, links) covers every other language.

import * as monaco from "monaco-editor/editor/editor.api";
import "monaco-editor/editor/browser/coreCommands";
import "monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution";
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/contextmenu/register";
import "monaco-editor/features/find/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/linesOperations/register";
import "monaco-editor/features/wordHighlighter/register";
import "monaco-editor/languages/definitions/cpp/register";
import "monaco-editor/languages/definitions/csharp/register";
import "monaco-editor/languages/definitions/css/register";
import "monaco-editor/languages/definitions/dockerfile/register";
import "monaco-editor/languages/definitions/go/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/languages/definitions/ini/register";
import "monaco-editor/languages/definitions/java/register";
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/markdown/register";
import "monaco-editor/languages/definitions/powershell/register";
import "monaco-editor/languages/definitions/protobuf/register";
import "monaco-editor/languages/definitions/python/register";
import "monaco-editor/languages/definitions/rust/register";
import "monaco-editor/languages/definitions/scss/register";
import "monaco-editor/languages/definitions/shell/register";
import "monaco-editor/languages/definitions/sql/register";
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/languages/definitions/xml/register";
import "monaco-editor/languages/definitions/yaml/register";
import "monaco-editor/language/json/monaco.contribution";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";

/** Editor worker as a module worker from our own bundle (CSP `worker-src 'self' blob:`). */
self.MonacoEnvironment = {
  getWorker: (_id, label) => (label === "json" ? new JsonWorker() : new EditorWorker()),
};

/** Themes matching `theme.css`; defined once and shared by the editor and the diff editor. */
const DARK_THEME = "nerve-dark";
const LIGHT_THEME = "nerve-light";
let themesDefined = false;

function defineThemes(): void {
  if (themesDefined) return;
  themesDefined = true;
  monaco.editor.defineTheme(DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#1e1e1e",
      "editorGutter.background": "#1e1e1e",
      "diffEditor.insertedTextBackground": "#9bb95533",
      "diffEditor.removedTextBackground": "#ff000033",
    },
  });
  monaco.editor.defineTheme(LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#ffffff",
      "editorGutter.background": "#ffffff",
      "diffEditor.insertedTextBackground": "#2ea04326",
      "diffEditor.removedTextBackground": "#f8514926",
    },
  });
}

export function monacoTheme(theme: "light" | "dark"): string {
  defineThemes();
  return theme === "dark" ? DARK_THEME : LIGHT_THEME;
}

/**
 * Extension → Monaco language id, limited to the tokenizers registered above;
 * anything else (including JSON and diff, whose grammars are not part of the
 * imported set) renders as plain text.
 */
const BY_EXTENSION: Record<string, string> = {
  c: "cpp",
  cc: "cpp",
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  go: "go",
  h: "cpp",
  hpp: "cpp",
  htm: "html",
  html: "html",
  ini: "ini",
  java: "java",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "javascript",
  less: "scss",
  md: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  proto: "protobuf",
  ps1: "powershell",
  py: "python",
  rs: "rust",
  scss: "scss",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  sql: "sql",
  toml: "ini",
  ts: "typescript",
  tsx: "typescript",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
};

const BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "shell",
  ".gitignore": "shell",
  ".dockerignore": "shell",
};

export function languageForPath(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const byName = BY_FILENAME[base];
  if (byName) return byName;
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  return BY_EXTENSION[base.slice(dot + 1)] ?? "plaintext";
}

export { monaco };
