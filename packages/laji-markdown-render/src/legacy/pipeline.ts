// marked → highlight.js → DOMPurify for plain Markdown text segments.
// Code fences and rich blocks are handled outside this module (see segments.ts).

import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import katex from "katex";

import { renderDiffFenceHtml } from "./diff-fence-html";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Lexer, Marked } from "marked";

import { copyIconHtml } from "../copy-icon-html";
import { enhanceMarkdownFileChips } from "./enhance-markdown-file-chips";
import { enhanceMarkdownSections } from "./enhance-markdown-sections";
import { enhanceMarkdownTables } from "./enhance-markdown-tables";
import { decodeFileLinkTarget, linkifyFilePaths } from "./linkify-paths";
import { repairCjkEmphasis } from "./repair-cjk-emphasis";

const LANGUAGES: Record<string, Parameters<typeof hljs.registerLanguage>[1]> = {
  bash,
  sh: bash,
  zsh: bash,
  shell,
  console: shell,
  css,
  diff,
  patch: diff,
  go,
  ini,
  toml: ini,
  java,
  javascript,
  js: javascript,
  jsx: javascript,
  json,
  markdown,
  md: markdown,
  python,
  py: python,
  rust,
  rs: rust,
  sql,
  typescript,
  ts: typescript,
  tsx: typescript,
  xml,
  html: xml,
  yaml,
  yml: yaml,
};
for (const [name, def] of Object.entries(LANGUAGES)) {
  hljs.registerLanguage(name, def);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Placeholder swapped for the localised copy-button label after rendering. */
export const COPY_LABEL_TOKEN = "\u0000copy\u0000";

const PURIFY_OPTIONS = {
  // `html` profile 的白名单里没有任何 SVG 元素：只开 html 时，代码块按钮里的复制图标
  // （`copyIconHtml()`）会被整段剥掉，只剩一个空方块。图标是管线自己拼的，正文里的
  // HTML 已由 `html()` 渲染器转义，所以放行 svg 不会给 markdown 正文开口子；
  // `svgFilters` 保持关闭，`<filter>` 一类不走这条路。
  USE_PROFILES: { html: true, svg: true },
  ADD_ATTR: [
    "data-copy",
    "target",
    "data-rc-id",
    "data-file-path",
    "data-file-line",
    "data-file-end-line",
    "rel",
    "aria-hidden",
  ],
  ADD_TAGS: ["div"],
  FORBID_TAGS: ["style", "form", "input", "iframe", "video", "object", "embed"],
};

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_META: Record<AlertKind, { label: string; icon: string }> = {
  note: { label: "Note", icon: "ℹ" },
  tip: { label: "Tip", icon: "💡" },
  important: { label: "Important", icon: "❗" },
  warning: { label: "Warning", icon: "⚠" },
  caution: { label: "Caution", icon: "🛑" },
};

const RE_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

function renderMathHtml(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr.trim(), {
      displayMode,
      throwOnError: false,
      output: "html",
    });
  } catch {
    return escapeHtml(expr);
  }
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start(src: string) {
        const i1 = src.indexOf("$$");
        const i2 = src.indexOf("\\[");
        if (i1 === -1) return i2;
        if (i2 === -1) return i1;
        return Math.min(i1, i2);
      },
      tokenizer(src: string) {
        const dollar = /^\$\$([\s\S]+?)\$\$(?:\n+|$)/.exec(src);
        if (dollar) {
          return { type: "mathBlock", raw: dollar[0], text: dollar[1] ?? "" };
        }
        const bracket = /^\\\[([\s\S]+?)\\\](?:\n+|$)/.exec(src);
        if (bracket) {
          return { type: "mathBlock", raw: bracket[0], text: bracket[1] ?? "" };
        }
        return undefined;
      },
      renderer(token) {
        const expr = typeof token.text === "string" ? token.text : "";
        return `<div class="md-math-block">${renderMathHtml(expr, true)}</div>\n`;
      },
    },
    {
      name: "mathInline",
      level: "inline",
      start(src: string) {
        const i1 = src.indexOf("$");
        const i2 = src.indexOf("\\(");
        if (i1 === -1) return i2;
        if (i2 === -1) return i1;
        return Math.min(i1, i2);
      },
      tokenizer(src: string) {
        const paren = /^\\\((.+?)\\\)/.exec(src);
        if (paren) {
          return { type: "mathInline", raw: paren[0], text: paren[1] ?? "" };
        }
        // Require non-space right after opening `$` and right before closing `$` so `$100` stays literal.
        const dollar = /^\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
        if (dollar) {
          return { type: "mathInline", raw: dollar[0], text: dollar[1] ?? "" };
        }
        return undefined;
      },
      renderer(token) {
        const expr = typeof token.text === "string" ? token.text : "";
        return `<span class="md-math-inline">${renderMathHtml(expr, false)}</span>`;
      },
    },
  ],
  renderer: {
    blockquote({ tokens }) {
      const first = tokens[0];
      if (first && first.type === "paragraph" && typeof first.raw === "string") {
        const m = RE_ALERT_MARKER.exec(first.raw.trimStart());
        if (m) {
          const kind = m[1]!.toLowerCase() as AlertKind;
          const meta = ALERT_META[kind];
          const strippedFirstRaw = first.raw.trimStart().slice(m[0].length);
          const restTokens = tokens.slice(1);
          const firstHtml = strippedFirstRaw.trim()
            ? `<p>${this.parser.parseInline(Lexer.lexInline(strippedFirstRaw))}</p>\n`
            : "";
          const restHtml = restTokens.length > 0 ? this.parser.parse(restTokens) : "";
          return (
            `<div class="md-alert md-alert--${kind}" role="note">` +
            `<div class="md-alert-title"><span class="md-alert-icon" aria-hidden="true">${meta.icon}</span><span>${meta.label}</span></div>` +
            `<div class="md-alert-body">${firstHtml}${restHtml}</div>` +
            `</div>\n`
          );
        }
      }
      return `<blockquote>\n${this.parser.parse(tokens)}</blockquote>\n`;
    },
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
      const langLower = language.toLowerCase();
      const isDiff = langLower === "diff" || langLower === "patch";
      const known = !isDiff && language !== "" && hljs.getLanguage(language) !== undefined;
      const body = isDiff
        ? renderDiffFenceHtml(text)
        : known
          ? hljs.highlight(text, { language, ignoreIllegals: true }).value
          : escapeHtml(text);
      const langLabel = escapeHtml(language || "text");
      const diffMod = isDiff ? " rc-code--diff" : "";
      return (
        `<div class="code-block rc-code rc-code--lang${diffMod}">` +
        `<div class="rc-code-head code-head"><div class="rc-code-head-left">` +
        `<span class="rc-lang-badge code-lang">${langLabel}</span></div>` +
        `<button type="button" class="rc-code-copy code-copy rc-card-copy rc-code-head-copy" data-copy="1" title="${COPY_LABEL_TOKEN}" aria-label="${COPY_LABEL_TOKEN}">${copyIconHtml()}</button></div>` +
        `<pre class="rc-code-body"><code class="hljs${known ? ` language-${langLabel}` : ""}">${body}</code></pre></div>`
      );
    },
    html({ text }) {
      // Allow rc-slot placeholders injected by extractInlineImages.
      if (/^\s*<div class="rc-slot" data-rc-id="[^"]+"><\/div>\s*$/.test(text)) return text;
      return escapeHtml(text);
    },
    link({ href, tokens }) {
      const file = decodeFileLinkTarget(href ?? "");
      const label = this.parser.parseInline(tokens);
      if (file) {
        const { path, line, endLine } = file;
        const tip = path + (line ? `:${line}${endLine ? `–${endLine}` : ""}` : "");
        const lineAttrs =
          (line ? ` data-file-line="${line}"` : "") +
          (endLine ? ` data-file-end-line="${endLine}"` : "");
        const className = line ? "md-file-link md-file-link--location" : "md-file-link";
        return (
          `<a href="#" class="${className}" data-file-path="${escapeHtml(path)}"${lineAttrs} title="${escapeHtml(tip)}">${label}</a>`
        );
      }
      const h = href ?? "";
      if (/^https?:\/\//i.test(h)) {
        return `<a href="${escapeHtml(h)}" class="md-external-link" target="_blank" rel="noopener noreferrer" title="${escapeHtml(h)}">${label}</a>`;
      }
      if (h) {
        return `<a href="${escapeHtml(h)}" title="${escapeHtml(h)}">${label}</a>`;
      }
      return `<a href="#">${label}</a>`;
    },
  },
});

export function stripYamlFrontmatter(text: string): string {
  const match = text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return text;
  // Require at least one YAML key: value line so an opening thematic break (`---`) isn't mistaken for frontmatter.
  if (!/^[A-Za-z0-9_.-]+\s*:/m.test(match[1] ?? "")) return text;
  return text.slice(match[0].length);
}

export function renderMarkdownHtml(
  text: string,
  copyLabel = "Copy",
  formatFileLines?: (line: number, endLine?: number) => string,
  enableFileLinks = true,
): string {
  // 模型偶尔会把特殊 token（`<|…|>`）漏进正文。DOMPurify 只当它是标签、把里面那截占位
  // 名当普通文字留下来，界面上于是出现 `<|place_holder_mm_span_0441|>` 这样的残留。这种
  // token 没有语义，渲染前整段摘掉；限定不跨行、不含尖括号，避免误伤真正的行内 HTML。
  const cleaned = stripYamlFrontmatter(text).replace(/<\|[^<>\n|]{1,64}\|>/g, "");
  // 标签占位 token 必须在 sanitize 之前换掉：DOMPurify 要过一遍 HTML 解析，解析器会把
  // U+0000 归一成 U+FFFD，token 就再也匹配不上，按钮的 title/aria-label 会原样露出
  // “�copy�”——也就是界面上看到的乱码提示。
  const labelled = marked
    .parse(linkifyFilePaths(repairCjkEmphasis(cleaned), false), { async: false })
    .split(COPY_LABEL_TOKEN)
    .join(escapeHtml(copyLabel));
  const sanitized = DOMPurify.sanitize(labelled, PURIFY_OPTIONS);
  return enhanceMarkdownFileChips(enhanceMarkdownSections(enhanceMarkdownTables(sanitized)), formatFileLines, enableFileLinks);
}

export { escapeHtml };
