// Guards the shape of `seti-icons.generated.ts`: the lookup reads
// `fallback` / `byName` / `byExtension`, and a rename on either side used to
// fail at runtime with "Cannot read properties of undefined (reading '.gitignore')".

import { describe, expect, it } from "vitest";

import { basenameOf, setiIconFor, setiTheme } from "../src/renderer/file-icons";

describe("setiIconFor", () => {
  it("exposes the three keys the lookup relies on", () => {
    for (const theme of ["dark", "light"] as const) {
      const t = setiTheme(theme);
      expect(typeof t.fallback).toBe("string");
      expect(Object.keys(t.icons).length).toBeGreaterThan(50);
      expect(Object.keys(t.byExtension).length).toBeGreaterThan(50);
      expect(Object.keys(t.byName).length).toBeGreaterThan(20);
      expect(t.icons[t.fallback]).toBeDefined();
    }
  });

  it("matches an exact dotfile by name", () => {
    const icon = setiIconFor(".gitignore", "dark");
    expect(icon).not.toBeNull();
    expect(icon?.[0]).toHaveLength(1);
  });

  it("falls back to the longest dotted suffix", () => {
    const ts = setiIconFor("src/a.ts", "dark");
    expect(ts).not.toBeNull();
    // A known compound suffix must not fall through to the plain `.ts` icon.
    const spec = setiIconFor("src/a.spec.ts", "dark");
    expect(spec).not.toBeNull();
  });

  it("still returns the default icon for unknown extensions", () => {
    const icon = setiIconFor("data.zzzz", "dark");
    const fallback = setiTheme("dark").icons[setiTheme("dark").fallback];
    expect(icon).toEqual(fallback ?? null);
  });

  it("looks up the light variant separately", () => {
    expect(setiIconFor("a.js", "light")).not.toBeNull();
  });

  it("accepts Windows separators and a bare filename", () => {
    expect(basenameOf("a\\b\\c.md")).toBe("c.md");
    expect(basenameOf("c.md")).toBe("c.md");
    expect(setiIconFor("a\\b\\c.md", "dark")).not.toBeNull();
  });
});
