/** Last non-empty line of reasoning text for collapsed Think summary preview (plain, single line). */
export function thoughtTailOneLine(raw: string): string {
  const t = raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (!t) return "";
  const lines = t.split("\n").map((line) =>
    line
      .replace(/^#+\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trim(),
  );
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line) return line.length > 160 ? `${line.slice(0, 157)}…` : line;
  }
  return "";
}
