// UI / harness / editor font presets for desktop appearance settings.

import type { DesktopSettings } from "./settings";

const UI_SIZE_STEPS = [12, 13, 14, 15, 16, 17, 18, 19, 20] as const;
const HARNESS_SIZE_STEPS = [10, 11, 12, 13, 14, 15, 16, 17, 18] as const;
const EDITOR_SIZE_STEPS = [10, 11, 12, 12.5, 13, 14, 15, 16, 18, 20] as const;

export type UiFontSizeId = `${(typeof UI_SIZE_STEPS)[number]}`;
export type HarnessFontSizeId = `${(typeof HARNESS_SIZE_STEPS)[number]}`;
export type EditorFontSizeId = `${(typeof EDITOR_SIZE_STEPS)[number]}`;

export type UiFontId =
  | "system"
  | "yahei"
  | "pingfang"
  | "segoe"
  | "notoSansSc"
  | "simsun"
  | "inter"
  | "sourceHan";

export type MonoFontId =
  | "cascadia"
  | "consolas"
  | "jetbrains"
  | "firacode"
  | "sourceCodePro"
  | "notoSansMono"
  | "sfMono";

export const UI_FONT_SIZES: readonly { id: UiFontSizeId; label: string; px: string; answerPx: string }[] =
  UI_SIZE_STEPS.map((n) => ({
    id: String(n) as UiFontSizeId,
    label: String(n),
    px: `${n}px`,
    answerPx: `${n + 1}px`,
  }));

export const HARNESS_FONT_SIZES: readonly { id: HarnessFontSizeId; label: string; px: string }[] =
  HARNESS_SIZE_STEPS.map((n) => ({
    id: String(n) as HarnessFontSizeId,
    label: String(n),
    px: `${n}px`,
  }));

export const EDITOR_FONT_SIZES: readonly { id: EditorFontSizeId; label: string; px: string }[] =
  EDITOR_SIZE_STEPS.map((n) => ({
    id: String(n) as EditorFontSizeId,
    label: String(n),
    px: `${n}px`,
  }));

export const UI_FONTS: readonly { id: UiFontId; css: string }[] = [
  {
    id: "system",
    css: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, "Ubuntu", "Droid Sans", sans-serif',
  },
  { id: "segoe", css: '"Segoe UI Variable", "Segoe UI", system-ui, sans-serif' },
  { id: "yahei", css: '"Microsoft YaHei UI", "Segoe UI", sans-serif' },
  { id: "pingfang", css: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif' },
  { id: "notoSansSc", css: '"Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif' },
  { id: "sourceHan", css: '"Source Han Sans SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif' },
  { id: "simsun", css: 'SimSun, "Songti SC", "Microsoft YaHei UI", serif' },
  { id: "inter", css: 'Inter, "Segoe UI", "PingFang SC", sans-serif' },
];

export const MONO_FONTS: readonly { id: MonoFontId; css: string }[] = [
  {
    id: "cascadia",
    css: 'ui-monospace, "Cascadia Mono", "Cascadia Code", "JetBrains Mono", SFMono-Regular, Menlo, Consolas, "Noto Sans Mono CJK SC", monospace',
  },
  { id: "jetbrains", css: '"JetBrains Mono", Consolas, monospace' },
  { id: "firacode", css: '"Fira Code", Consolas, monospace' },
  { id: "sourceCodePro", css: '"Source Code Pro", Consolas, monospace' },
  { id: "consolas", css: 'Consolas, "Courier New", monospace' },
  { id: "notoSansMono", css: '"Noto Sans Mono", Consolas, "Noto Sans Mono CJK SC", monospace' },
  { id: "sfMono", css: 'SFMono-Regular, Menlo, Monaco, Consolas, monospace' },
];

const UI_SIZE_IDS = new Set<string>(UI_FONT_SIZES.map((s) => s.id));
const HARNESS_IDS = new Set<string>(HARNESS_FONT_SIZES.map((s) => s.id));
const EDITOR_SIZE_IDS = new Set<string>(EDITOR_FONT_SIZES.map((s) => s.id));
const UI_FONT_IDS = new Set(UI_FONTS.map((f) => f.id));
const MONO_FONT_IDS = new Set(MONO_FONTS.map((f) => f.id));

export function normalizeUiFontSize(raw: unknown, fallback: UiFontSizeId): UiFontSizeId {
  return typeof raw === "string" && UI_SIZE_IDS.has(raw) ? (raw as UiFontSizeId) : fallback;
}

export function normalizeHarnessFontSize(raw: unknown, fallback: HarnessFontSizeId): HarnessFontSizeId {
  return typeof raw === "string" && HARNESS_IDS.has(raw) ? (raw as HarnessFontSizeId) : fallback;
}

/** Legacy default when `timelineMetaFontSize` is absent: UI size minus one step (clamped to harness scale). */
export function defaultTimelineMetaFontSize(uiFontSize: UiFontSizeId): HarnessFontSizeId {
  const ui = parseInt(uiFontSize, 10);
  const target = Number.isFinite(ui) ? ui - 1 : 13;
  const clamped = Math.max(10, Math.min(18, target));
  const id = String(clamped);
  return HARNESS_IDS.has(id) ? (id as HarnessFontSizeId) : "13";
}

export function normalizeEditorFontSize(raw: unknown, fallback: EditorFontSizeId): EditorFontSizeId {
  return typeof raw === "string" && EDITOR_SIZE_IDS.has(raw) ? (raw as EditorFontSizeId) : fallback;
}

export function normalizeUiFont(raw: unknown, fallback: UiFontId): UiFontId {
  return typeof raw === "string" && UI_FONT_IDS.has(raw as UiFontId) ? (raw as UiFontId) : fallback;
}

export function normalizeMonoFont(raw: unknown, fallback: MonoFontId): MonoFontId {
  return typeof raw === "string" && MONO_FONT_IDS.has(raw as MonoFontId) ? (raw as MonoFontId) : fallback;
}

export interface ResolvedTypography {
  vscodeFontSize: string;
  vscodeFontFamily: string;
  editorFontFamily: string;
  editorFontSize: string;
  answerSize: string;
  harnessSize: string;
  timelineMetaSize: string;
}

/** Activity-stream type scale (`--as-fs-*` in laji-ui); derived from UI + harness sizes. */
export interface ActivityStreamScale {
  secondary: string;
  tag: string;
  micro: string;
  /** Harness row icon (Think / MCP plug / Explore). */
  iconPx: string;
  /** Fold chevrons beside harness rows. */
  chevPx: string;
}

function pxNum(px: string): number {
  const n = parseFloat(px);
  return Number.isFinite(n) ? n : 14;
}

function fmtPx(n: number, min = 10): string {
  return `${Math.max(min, Math.round(n * 2) / 2)}px`;
}

export function activityStreamScaleFromResolved(t: ResolvedTypography): ActivityStreamScale {
  const ui = pxNum(t.vscodeFontSize);
  const harness = pxNum(t.harnessSize);
  const meta = pxNum(t.timelineMetaSize);
  return {
    secondary: t.timelineMetaSize,
    tag: fmtPx(ui - 2),
    micro: fmtPx(Math.min(meta - 1, harness - 1.5, ui - 2.5)),
    iconPx: fmtPx(harness + 2, 12),
    chevPx: fmtPx(harness * 0.85, 10),
  };
}

export function resolveTypography(
  s: Pick<
    DesktopSettings,
    "uiFontSize" | "harnessFontSize" | "timelineMetaFontSize" | "editorFontSize" | "uiFont" | "monoFont"
  >,
): ResolvedTypography {
  const uiSize = UI_FONT_SIZES.find((x) => x.id === s.uiFontSize) ?? UI_FONT_SIZES.find((x) => x.id === "14")!;
  const harness = HARNESS_FONT_SIZES.find((x) => x.id === s.harnessFontSize) ?? HARNESS_FONT_SIZES.find((x) => x.id === "14")!;
  const meta =
    HARNESS_FONT_SIZES.find((x) => x.id === s.timelineMetaFontSize) ??
    HARNESS_FONT_SIZES.find((x) => x.id === defaultTimelineMetaFontSize(s.uiFontSize))!;
  const editorSize = EDITOR_FONT_SIZES.find((x) => x.id === s.editorFontSize) ?? EDITOR_FONT_SIZES.find((x) => x.id === "12.5")!;
  const uiFont = UI_FONTS.find((x) => x.id === s.uiFont) ?? UI_FONTS[0]!;
  const monoFont = MONO_FONTS.find((x) => x.id === s.monoFont) ?? MONO_FONTS[0]!;
  return {
    vscodeFontSize: uiSize.px,
    vscodeFontFamily: uiFont.css,
    editorFontFamily: monoFont.css,
    editorFontSize: editorSize.px,
    answerSize: uiSize.answerPx,
    harnessSize: harness.px,
    timelineMetaSize: meta.px,
  };
}

export interface TypographyStyleHost {
  style: { setProperty(name: string, value: string): void };
}

/** Apply typography CSS variables on the renderer root (or any element with CSSStyleDeclaration). */
export function applyTypographyVars(
  host: TypographyStyleHost,
  s: Pick<
    DesktopSettings,
    "uiFontSize" | "harnessFontSize" | "timelineMetaFontSize" | "editorFontSize" | "uiFont" | "monoFont" | "textWeight"
  >,
): void {
  const t = resolveTypography(s);
  const scale = activityStreamScaleFromResolved(t);
  const style = host.style;
  style.setProperty("--laji-font-size", t.vscodeFontSize);
  style.setProperty("--laji-font-family", t.vscodeFontFamily);
  style.setProperty("--laji-editor-font-family", t.editorFontFamily);
  style.setProperty("--laji-editor-font-size", t.editorFontSize);
  style.setProperty("--nv-answer-size", t.answerSize);
  style.setProperty("--nv-answer-font", t.vscodeFontFamily);
  style.setProperty("--as-fs-harness", t.harnessSize);
  style.setProperty("--as-fs-body", t.answerSize);
  style.setProperty("--harness-font-size", t.harnessSize);
  style.setProperty("--laji-harness-fs", t.harnessSize);
  style.setProperty("--laji-as-secondary", scale.secondary);
  style.setProperty("--laji-as-tag", scale.tag);
  style.setProperty("--laji-as-micro", scale.micro);
  style.setProperty("--laji-harness-icon-px", scale.iconPx);
  style.setProperty("--laji-harness-chev-px", scale.chevPx);
  // 正文加粗：只改正文基准与强调字重，标题/按钮不受影响。
  style.setProperty("--laji-text-weight", s.textWeight === "bold" ? "520" : "400");
  // 强调始终 700：590 与正文几乎同重，加粗标签和小节标题在屏幕上读不出层级。
  style.setProperty("--nv-answer-em-weight", "700");
}
