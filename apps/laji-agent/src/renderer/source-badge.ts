// Shared identity helpers for market sources: the left filter panel and the
// "manage sources" dialog must paint the same source with the same colour and
// the same mark, otherwise the two views look unrelated.

/** Stable hue for a source name — same name always gets the same badge colour. */
export function sourceHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

/**
 * Short mark for the swatch. Latin prefixes keep their own letters (`DSH` → DSH,
 * `AstrBot …` → AS) because CJK initials read badly next to them (`D插`); pure
 * CJK names fall back to the first two characters (`团队源` → 团队).
 */
export function sourceAbbr(name: string): string {
  const clean = name.replace(/^(laji|pluginhub)\s*/i, "").trim() || name;
  const first = clean.split(/[\s._/-]+/).filter(Boolean)[0] ?? clean;
  const latin = /^[A-Za-z][A-Za-z0-9]*$/.test(first);
  if (latin) return (first.length <= 3 ? first : first.slice(0, 2)).toUpperCase();
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2 && /^[\u4e00-\u9fa5]/.test(parts[0]!)) return parts[0]!.slice(0, 2);
  return clean.slice(0, 2).toUpperCase();
}

/** Entries without a market source row (bundled-only packs) belong to the official source. */
export const OFFICIAL_SOURCE_KEY = "PluginHub";
