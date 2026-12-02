/** Parsed line from `.laji/memory.md` (`- [date] note`). */
export type MemoryEntryKind = "session_digest" | "remember" | "other";

export interface MemoryEntry {
  date: string;
  body: string;
  kind: MemoryEntryKind;
  raw: string;
}

export function parseMemoryMarkdown(text: string): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("- ")) continue;
    const rest = trimmed.slice(2).trimStart();
    let date = "";
    let body = rest;
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end > 0) {
        date = rest.slice(1, end).trim();
        body = rest.slice(end + 1).trim();
      }
    }
    const kind: MemoryEntryKind = body.startsWith("Session ")
      ? "session_digest"
      : body.length > 0
        ? "remember"
        : "other";
    out.push({ date, body, kind, raw: trimmed });
  }
  return out;
}

/** Rough token estimate for UI hints (same CHARS_PER_TOKEN ≈ 4 as context engine). */
export function estimateMemoryTokens(text: string): number {
  const n = text.trim().length;
  if (n === 0) return 0;
  return Math.max(1, Math.ceil(n / 4));
}
