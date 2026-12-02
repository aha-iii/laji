// Which token palette the fenced-code renderer asks Shiki for.
//
// Shiki inlines per-token colours, so this choice cannot be corrected by CSS later: asking for
// `light-plus` under a dark workbench paints near-black tokens on the `textCodeBlock` background.
// `data-theme` is this app's own switch. A host that paints from its own palette and sets no
// attribute (the VS Code webview injects `--laji-*` tokens and leaves `<html>` bare) is read
// from that palette instead.

/** Mean luma below this reads as a dark surface (0–255, mid-grey ~128). */
export const DARK_LUMA_MAX = 128;

/** Luma of a CSS colour, or null when the value is empty / unparseable / see-through. */
export function parseLuma(value: string | null | undefined): number | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(raw);
  if (hex) {
    const digits = hex[1] ?? "";
    const parts =
      digits.length <= 4
        ? [...digits.slice(0, 3)].map((d) => d + d)
        : [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 6)];
    return lumaOf(parts.map((p) => Number.parseInt(p, 16)));
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(raw);
  if (!fn) return null; // `var(...)`, `transparent`, named colours — nothing to measure
  const parts = (fn[1] ?? "").split(/[\s,/]+/).filter(Boolean);
  const alpha = parts.length > 3 ? Number.parseFloat(parts[3] ?? "1") : 1;
  if (!(alpha > 0.5)) return null; // a see-through colour says nothing about the surface below
  const rgb = parts.slice(0, 3).map((p) => Number.parseFloat(p));
  return lumaOf(rgb);
}

function lumaOf(rgb: number[]): number | null {
  const [r, g, b] = rgb;
  if (r === undefined || g === undefined || b === undefined) return null;
  if ([r, g, b].some((n) => Number.isNaN(n))) return null;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Luma of the surface a fence paints on, given a CSS-variable reader and the body background.
 * The fence background itself wins over the editor background; the body is the last resort.
 */
export function surfaceLuma(
  readVariable: (name: string) => string,
  bodyBackground: string,
): number | null {
  for (const name of ["--laji-textCodeBlock-background", "--laji-editor-background"]) {
    const luma = parseLuma(readVariable(name));
    if (luma !== null) return luma;
  }
  return parseLuma(bodyBackground);
}

/** Final light/dark decision for the syntax palette. */
export function decideDark(input: {
  themeAttr: string | null | undefined;
  surfaceLuma: number | null;
  prefersDark: boolean;
}): boolean {
  if (input.themeAttr === "dark") return true;
  if (input.themeAttr === "light") return false;
  if (input.surfaceLuma !== null) return input.surfaceLuma < DARK_LUMA_MAX;
  return input.prefersDark;
}
