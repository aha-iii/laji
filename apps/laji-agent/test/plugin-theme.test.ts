// DSH 主题插件 → Laji 皮肤包：只测纯数据转换（读 token / 映射 / 生成 CSS）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildSkinDraft, readDshThemes, skinIdFor } from "../src/main/plugin-theme";

const roots: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-theme-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The shape DSH theme plugins ship: two schemes, a pile of `--dsw-alias-*` tokens. */
function writeThemeJson(root: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "themes.json"),
    JSON.stringify({
      "demo-light": {
        id: "demo-light",
        colorScheme: "light",
        tokens: {
          "--dsw-alias-bg-base": "#ebe8e3",
          "--dsw-alias-bg-layer-1": "rgba(251, 250, 248, 0.94)",
          "--dsw-alias-bg-layer-2": "rgba(244, 241, 237, 0.96)",
          "--dsw-alias-border-l2": "rgba(111, 31, 33, 0.16)",
          "--dsw-alias-label-primary": "#252426",
          "--dsw-alias-label-secondary": "#6f6a67",
          "--dsw-alias-brand-primary": "#9e2f2e",
          "--dsw-alias-state-error-primary": "#a73736",
        },
      },
      "demo-dark": {
        id: "demo-dark",
        colorScheme: "dark",
        tokens: {
          "--dsw-alias-bg-base": "#16151a",
          "--dsw-alias-bg-layer-1": "#1d1b21",
          "--dsw-alias-bg-layer-2": "#26232b",
          "--dsw-alias-border-l2": "rgba(255, 255, 255, 0.12)",
          "--dsw-alias-label-primary": "#f2eff5",
          "--dsw-alias-label-secondary": "#a79fae",
          "--dsw-alias-brand-primary": "#e8685f",
          "--dsw-alias-state-error-primary": "#f2655d",
        },
      },
    }),
    "utf8",
  );
}

describe("readDshThemes", () => {
  it("reads both schemes out of themes.json", () => {
    const root = tmp();
    writeThemeJson(root);
    const themes = readDshThemes(root);
    expect(themes.map((t) => `${t.id}:${t.scheme}`).sort()).toEqual(["demo-dark:dark", "demo-light:light"]);
    expect(themes[0]!.tokens["bg-base"]).toMatch(/^#/);
  });

  it("falls back to a stylesheet that only ships --dsw-* variables", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, "skins", "nebula"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "skins", "nebula", "theme.css"),
      [
        ":root {",
        "  --dsw-alias-bg-base: #05070d;",
        "  --dsw-alias-bg-layer-1: #0a1020;",
        "  --dsw-alias-label-primary: #e8f1ff;",
        "  --dsw-alias-brand-primary: #3a7bff;",
        "  --dsw-alias-border-l2: #1e3a6b;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const themes = readDshThemes(root);
    expect(themes).toHaveLength(1);
    expect(themes[0]!.scheme).toBe("dark");
    expect(themes[0]!.id).toBe("theme");
  });

  it("returns nothing for a repo with no theme data", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
    expect(readDshThemes(root)).toEqual([]);
  });
});

describe("buildSkinDraft", () => {
  it("scopes both palettes to the skin id so the user's light/dark toggle still works", () => {
    const root = tmp();
    writeThemeJson(root);
    const draft = buildSkinDraft(readDshThemes(root), "hub-demo", "Demo（DSH 主题）");
    expect(draft).not.toBeNull();
    const css = draft!.css;
    expect(css).toContain(':root[data-workbench-skin="hub-demo"] {');
    expect(css).toContain(':root[data-workbench-skin="hub-demo"][data-theme="light"] {');
    // Dark palette is the unqualified block; light hangs off [data-theme="light"].
    expect(css.indexOf("#16151a")).toBeLessThan(css.indexOf("#ebe8e3"));
    // Only Laji tokens reach the stylesheet — no `--dsw-*` leakage.
    expect(css).not.toContain("--dsw-");
    expect(draft!.manifest.id).toBe("hub-demo");
    // Two schemes: the pack must not force one.
    expect(draft!.manifest.theme).toBeUndefined();
    expect(draft!.manifest.chrome).toEqual({ color: "#16151a", symbolColor: "#a79fae" });
  });

  it("pins the scheme when the repo only ships one palette", () => {
    const root = tmp();
    writeThemeJson(root);
    const onlyDark = readDshThemes(root).filter((t) => t.scheme === "dark");
    const draft = buildSkinDraft(onlyDark, "hub-demo", "Demo");
    expect(draft!.manifest.theme).toBe("dark");
    expect(draft!.css).not.toContain('[data-theme="light"]');
  });

  it("maps the DSH state tokens onto Laji's status colours", () => {
    const root = tmp();
    writeThemeJson(root);
    const draft = buildSkinDraft(readDshThemes(root), "hub-demo", "Demo")!;
    expect(draft.css).toContain("--nd-error: #f2655d;");
    expect(draft.css).toContain("--nd-accent: #e8685f;");
    expect(draft.css).toContain("--nd-bg: #16151a;");
    expect(draft.css).toContain("--laji-foreground: #f2eff5;");
  });
});

describe("skinIdFor", () => {
  it("turns a reverse-DNS plugin id into a valid skin id", () => {
    expect(skinIdFor("hub.dsh-angelina-themes")).toBe("hub-dsh-angelina-themes");
    expect(skinIdFor("@scope/pkg")).toBe("scope-pkg");
    expect(skinIdFor("!!!")).toBe("dsh-skin");
    // skin.json 的 id 同时是 CSS 作用域与目录名
    expect(skinIdFor("hub.dsh-angelina-themes")).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
  });
});
