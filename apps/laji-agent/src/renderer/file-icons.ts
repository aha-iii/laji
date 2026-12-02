// Lookup layer over the generated Seti tables so callers pass a path, not an
// icon name. Mirrors VS Code's `getIconForFile`: exact basename first, then the
// longest dotted suffix (`a.spec.ts` prefers `spec.ts` over `ts`).
import { SETI_DARK, SETI_LIGHT, type SetiIcon, type SetiTheme } from "./seti-icons.generated";

export type DocTheme = "light" | "dark";

export function basenameOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut === -1 ? path : path.slice(cut + 1);
}

export function setiTheme(theme: DocTheme): SetiTheme {
  return theme === "light" ? SETI_LIGHT : SETI_DARK;
}

export function setiIconFor(path: string, theme: DocTheme = "dark"): SetiIcon | null {
  const t = setiTheme(theme);
  const name = basenameOf(path).toLowerCase();
  if (name === "") return null;
  const byName = t.byName[name];
  if (byName !== undefined) return t.icons[byName] ?? null;
  for (let i = name.indexOf("."); i !== -1 && i < name.length - 1; i = name.indexOf(".", i + 1)) {
    const hit = t.byExtension[name.slice(i + 1)];
    if (hit !== undefined) return t.icons[hit] ?? null;
  }
  return t.icons[t.fallback] ?? null;
}
