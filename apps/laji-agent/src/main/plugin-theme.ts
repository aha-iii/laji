// DSH 主题插件 → Laji 皮肤包。
//
// DSH 市场里「主题 / 皮肤」类（1340 条）的插件本质是一张 CSS 变量表：仓库里的
// `themes.json` 写成 `{ "<theme-id>": { colorScheme, tokens: { "--dsw-alias-*": 值 } } }`，
// 更老的皮肤仓库直接把同一批变量写在 `.css` 里。Laji 的皮肤包也是「一组 CSS 变量 +
// 一张清单」，两边能对上，所以这类插件不是「只能看」，而是可以真的装成皮肤、装完立刻生效。
//
// 这里只做纯数据转换（不碰网络、不执行上游代码）：读 token → 按映射表翻成 Laji 的
// `--nd-*` / `--laji-*` → 生成 `skin/skin.json` + `skin/skin.css`。

import * as fs from "node:fs";
import * as path from "node:path";

export interface DshTheme {
  /** 上游主题 id（`angelina-dark`）。 */
  id: string;
  scheme: "dark" | "light";
  tokens: Record<string, string>;
  /** 来源文件（相对仓库根），写进皮肤描述方便溯源。 */
  source: string;
}

/**
 * Laji 变量 ← DSH token 候选（按顺序取第一个存在的）。
 *
 * DSH 的语义是分层的（bg-base / layer-1..3、label-primary..quaternary），Laji 只有
 * 十来根主 token；这里挑的是「同一层语义」的对应项，不是按名字硬凑。
 */
const TOKEN_MAP: Array<[target: string, sources: string[]]> = [
  ["--nd-bg", ["bg-base"]],
  ["--nd-surface", ["bg-layer-1", "bg-primary", "bg-base"]],
  ["--nd-surface-2", ["bg-layer-2", "bg-layer-3", "bg-module-platform"]],
  ["--nd-border", ["border-l2", "border-l1", "border-secondary"]],
  ["--nd-muted", ["label-tertiary", "label-secondary", "label-caption"]],
  ["--nd-fg", ["label-primary", "label-primary-dimmed"]],
  ["--nd-accent", ["brand-primary", "button-primary-fill", "state-business-primary"]],
  ["--nd-accent-soft", ["fill-l2", "bg-multi-select", "bg-skeleton"]],
  ["--nd-ok", ["state-success-primary"]],
  ["--nd-warn", ["state-warn-primary"]],
  ["--nd-error", ["state-error-primary"]],
  ["--nd-link", ["brand-primary", "brand-text"]],
  ["--nd-running", ["state-business-primary", "brand-primary"]],
  ["--nd-bg-subtle", ["bg-layer-2", "bg-layer-3"]],
  ["--nd-bg-soft", ["fill-l2", "bg-multi-select"]],
  ["--nd-chip-bg", ["fill-l2", "bg-multi-select"]],
  ["--laji-editor-background", ["bg-layer-1", "bg-primary", "bg-base"]],
  ["--laji-sideBar-background", ["bg-base"]],
  ["--laji-foreground", ["label-primary"]],
  ["--laji-descriptionForeground", ["label-secondary", "label-tertiary"]],
  ["--laji-widget-border", ["border-l2", "border-l1"]],
  ["--laji-panel-border", ["border-l1", "border-secondary"]],
  ["--laji-input-background", ["bg-layer-1", "bg-primary"]],
  ["--laji-input-border", ["border-l2", "border-l1"]],
  ["--laji-input-foreground", ["label-primary"]],
  ["--laji-button-background", ["button-primary-fill", "brand-primary"]],
  ["--laji-button-foreground", ["label-primary-foreground", "label-inverse"]],
  ["--laji-button-hoverBackground", ["button-primary-hover", "brand-primary"]],
  ["--laji-textLink-foreground", ["brand-primary", "brand-text"]],
  ["--laji-errorForeground", ["state-error-primary"]],
  ["--laji-terminal-background", ["bg-base", "bg-layer-1"]],
  ["--laji-terminal-foreground", ["label-primary"]],
  ["--laji-panel-background", ["bg-layer-1", "bg-primary"]],
  ["--laji-dropdown-background", ["bg-layer-2", "bg-layer-1"]],
  ["--laji-dropdown-border", ["border-l2", "border-l1"]],
  ["--laji-badge-background", ["bg-layer-3", "bg-layer-2"]],
  ["--laji-badge-foreground", ["label-primary"]],
  ["--laji-editorGroupHeader-tabsBackground", ["bg-layer-2", "bg-layer-1"]],
];

/** DSH token 名两种写法都见过：`--dsw-alias-bg-base` 与不带 alias 的 `--dsw-bg-base`。 */
function normalizeTokenKey(key: string): string | null {
  const match = /^--dsw-(?:alias-)?(.+)$/.exec(key.trim());
  return match ? match[1]!.toLowerCase() : null;
}

function normalizeTokens(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = normalizeTokenKey(key);
    if (name === null || typeof value !== "string") continue;
    const text = value.trim();
    if (text !== "") out[name] = text;
  }
  return out;
}

/** #rgb / #rrggbb / rgba(...) → 0..1 亮度；判不出返回 null。 */
function luminance(value: string | undefined): number | null {
  if (value === undefined) return null;
  const text = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,8})$/.exec(text);
  if (hex) {
    let digits = hex[1]!;
    if (digits.length === 3 || digits.length === 4) digits = digits.slice(0, 3).replace(/./g, (c) => c + c);
    const r = parseInt(digits.slice(0, 2), 16);
    const g = parseInt(digits.slice(2, 4), 16);
    const b = parseInt(digits.slice(4, 6), 16);
    if ([r, g, b].some((n) => Number.isNaN(n))) return null;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  const rgb = /^rgba?\(\s*(\d+)[^\d]+(\d+)[^\d]+(\d+)/.exec(text);
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  return null;
}

function schemeOf(tokens: Record<string, string>, declared: unknown): "dark" | "light" | null {
  if (declared === "dark" || declared === "light") return declared;
  const l = luminance(tokens["bg-base"] ?? tokens["bg-layer-1"]);
  if (l === null) return null;
  return l < 0.5 ? "dark" : "light";
}

/** Every `--dsw-*: value` declaration in a stylesheet, as one token map. */
function tokensFromCss(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of text.matchAll(/(--dsw-[a-z0-9-]+)\s*:\s*([^;{}]+);/gi)) {
    const name = normalizeTokenKey(match[1]!);
    if (name !== null) out[name] = match[2]!.trim();
  }
  return out;
}

const THEME_JSON_NAME = /(^|[/-])themes?(-[a-z0-9-]+)?\.json$/i;
const MAX_DEPTH = 4;
const SKIP = new Set([".git", ".github", "node_modules", "dist", "build", "docs", "test", "tests"]);

function walkFiles(root: string, accept: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!SKIP.has(name)) walk(full, depth + 1);
      } else if (accept(path.relative(root, full).split(path.sep).join("/"))) {
        out.push(full);
      }
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Theme definitions found in a DSH repo. JSON themes win over CSS ones: a repo
 * that ships `themes.json` has already resolved light/dark variants, while a
 * bare CSS file only gives one palette and needs its scheme guessed.
 */
export function readDshThemes(repoRoot: string): DshTheme[] {
  const themes: DshTheme[] = [];
  for (const file of walkFiles(repoRoot, (rel) => THEME_JSON_NAME.test(rel))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rel = path.relative(repoRoot, file).split(path.sep).join("/");
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") continue;
      const rec = value as { tokens?: unknown; colorScheme?: unknown; id?: unknown };
      if (rec.tokens === null || typeof rec.tokens !== "object") continue;
      const tokens = normalizeTokens(rec.tokens as Record<string, unknown>);
      if (Object.keys(tokens).length < 5) continue;
      const scheme = schemeOf(tokens, rec.colorScheme);
      if (scheme === null) continue;
      const themeId = typeof rec.id === "string" && rec.id.trim() !== "" ? rec.id.trim() : id;
      themes.push({ id: themeId, scheme, tokens, source: rel });
    }
  }
  if (themes.length > 0) return themes;

  // Fallback: a skin repo that only ships CSS (`--dsw-*` declarations inline).
  for (const file of walkFiles(repoRoot, (rel) => rel.toLowerCase().endsWith(".css"))) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const tokens = tokensFromCss(text);
    if (Object.keys(tokens).length < 5) continue;
    const scheme = schemeOf(tokens, null);
    if (scheme === null) continue;
    const rel = path.relative(repoRoot, file).split(path.sep).join("/");
    const id = path.basename(file, path.extname(file)).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    themes.push({ id: id === "" ? "theme" : id, scheme, tokens, source: rel });
  }
  return themes;
}

/** One `--var: value;` block for a theme, scoped to the Laji skin id. */
function cssBlock(theme: DshTheme, scope: string): string {
  const lines = [`${scope} {`, `  color-scheme: ${theme.scheme};`];
  for (const [target, sources] of TOKEN_MAP) {
    const value = pick(theme, sources);
    if (value !== undefined) lines.push(`  ${target}: ${value};`);
  }
  lines.push("}");
  return lines.join("\n");
}

function pick(theme: DshTheme, sources: string[]): string | undefined {
  for (const name of sources) {
    const value = theme.tokens[name];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

export interface SkinDraft {
  /** skin.json 内容（id/name 已按上游主题命名）。 */
  manifest: Record<string, unknown>;
  css: string;
  /** 参与转换的上游主题 id，用于回显。 */
  themes: string[];
}

/**
 * Build a Laji skin pack out of DSH themes.
 *
 * Two schemes in the repo → the skin follows the user's light/dark toggle (no
 * forced `theme` in the manifest); one scheme → the pack pins that scheme, the
 * same way a hand-written dark pack does.
 */
export function buildSkinDraft(themes: DshTheme[], skinId: string, displayName: string): SkinDraft | null {
  const dark = themes.find((t) => t.scheme === "dark");
  const light = themes.find((t) => t.scheme === "light");
  if (dark === undefined && light === undefined) return null;

  // Only the tokens Laji actually consumes: dumping 114 `--dsw-*` variables into
  // the stylesheet would be dead weight in every renderer frame.
  const scope = `:root[data-workbench-skin="${skinId}"]`;
  const parts: string[] = [
    `/* 由 DSH 主题插件转换：${themes.map((t) => `${t.id} (${t.source})`).join(" / ")} */`,
    `/* 只取配色，不含上游的图片/视差/注入脚本——那些是 DSH 宿主的东西。 */`,
  ];

  const base = dark ?? light!;
  parts.push(cssBlock(base, scope));
  if (dark && light) {
    // Skin id stays on the root when the user flips theme, so the light palette
    // can hang off the same selector instead of needing a second pack.
    parts.push(cssBlock(light, `${scope}[data-theme="light"]`));
  }

  const shadow = base.scheme === "dark" ? "0 12px 40px rgba(0, 0, 0, 0.5)" : "0 2px 16px rgba(0, 0, 0, 0.06)";
  parts.push(`${scope} {\n  --nd-shadow: ${shadow};\n}`);

  const manifest: Record<string, unknown> = {
    id: skinId,
    name: displayName,
    description: `从 DSH 主题 ${themes.map((t) => t.id).join(" / ")} 转换，配色沿用上游 token（不含图片与注入脚本）。`,
  };
  if (dark === undefined) manifest.theme = "light";
  if (light === undefined) manifest.theme = "dark";

  const bg = pick(base, ["bg-base", "bg-layer-1"]);
  const symbol = pick(base, ["label-secondary", "label-tertiary"]);
  if (bg !== undefined && symbol !== undefined) manifest.chrome = { color: bg, symbolColor: symbol };

  return { manifest, css: `${parts.join("\n\n")}\n`, themes: themes.map((t) => t.id) };
}

/** Filesystem-safe skin id from a plugin id (`hub.dsh-x` → `hub-dsh-x`). */
export function skinIdFor(pluginId: string): string {
  const slug = pluginId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64)
    .replace(/[-_]+$/, "");
  return slug === "" ? "dsh-skin" : slug;
}
