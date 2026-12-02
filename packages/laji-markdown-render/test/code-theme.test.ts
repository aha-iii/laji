import { describe, expect, it } from "vitest";

import { decideDark, parseLuma, surfaceLuma } from "../src/legacy/components/code-theme";

const near = (actual: number | null, expected: number) => {
  expect(actual).not.toBeNull();
  expect(Math.abs((actual ?? 0) - expected)).toBeLessThan(0.5);
};

describe("parseLuma — host palette values", () => {
  it("reads the VS Code code-block token", () => {
    // Dark Modern `textCodeBlock.background`
    near(parseLuma("#2b2b2b"), 0.2126 * 43 + 0.7152 * 43 + 0.0722 * 43);
    near(parseLuma("#1e1e1e"), 30);
    near(parseLuma("#ffffff"), 255);
  });

  it("expands the three-digit form", () => {
    near(parseLuma("#fff"), 255);
    near(parseLuma("#000"), 0);
  });

  it("reads rgb()/rgba() with spaces, commas or slashes", () => {
    near(parseLuma("rgb(43, 43, 43)"), 43);
    near(parseLuma("rgba(43 43 43 / 0.9)"), 43);
    near(parseLuma("rgba(43,43,43,1)"), 43);
  });

  it("rejects values it cannot measure", () => {
    expect(parseLuma("")).toBeNull();
    expect(parseLuma(null)).toBeNull();
    expect(parseLuma(undefined)).toBeNull();
    // A see-through surface would otherwise read as black and flip the palette.
    expect(parseLuma("rgba(43,43,43,0)")).toBeNull();
    expect(parseLuma("rgba(43,43,43,0.2)")).toBeNull();
    // Unresolved variables and keywords carry no numbers.
    expect(parseLuma("var(--laji-textCodeBlock-background)")).toBeNull();
    expect(parseLuma("transparent")).toBeNull();
    expect(parseLuma("rgb(a, b, c)")).toBeNull();
  });
});

describe("surfaceLuma — which surface wins", () => {
  const reader = (vars: Record<string, string>) => (name: string) => vars[name] ?? "";

  it("prefers the code-block background over the editor background", () => {
    const luma = surfaceLuma(reader({ "--laji-textCodeBlock-background": "#2b2b2b", "--laji-editor-background": "#ffffff" }), "#ffffff");
    near(luma, 43);
  });

  it("falls back to the editor background", () => {
    const luma = surfaceLuma(reader({ "--laji-editor-background": "#1f1f1f" }), "#ffffff");
    near(luma, 31);
  });

  it("falls back to the body background last", () => {
    const luma = surfaceLuma(reader({}), "rgb(24, 24, 24)");
    near(luma, 24);
  });

  it("returns null when nothing is measurable", () => {
    expect(surfaceLuma(reader({}), "rgba(0,0,0,0)")).toBeNull();
  });
});

describe("decideDark — palette switch", () => {
  it("obeys an explicit data-theme above any measured surface", () => {
    expect(decideDark({ themeAttr: "dark", surfaceLuma: 250, prefersDark: false })).toBe(true);
    expect(decideDark({ themeAttr: "light", surfaceLuma: 20, prefersDark: true })).toBe(false);
  });

  it("reads the host palette when no attribute is set (VS Code webview)", () => {
    expect(decideDark({ themeAttr: null, surfaceLuma: 43, prefersDark: false })).toBe(true);
    expect(decideDark({ themeAttr: undefined, surfaceLuma: 240, prefersDark: true })).toBe(false);
  });

  it("falls back to prefers-color-scheme when the host exposes no palette", () => {
    expect(decideDark({ themeAttr: null, surfaceLuma: null, prefersDark: true })).toBe(true);
    expect(decideDark({ themeAttr: null, surfaceLuma: null, prefersDark: false })).toBe(false);
  });
});
