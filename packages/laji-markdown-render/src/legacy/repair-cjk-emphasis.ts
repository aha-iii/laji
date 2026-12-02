/**
 * CommonMark flanking rules break bold/strikethrough when a CJK word touches
 * punctuation inside the delimiters, e.g. `所以**"忘记"永远是软删除**：`:
 * the opener `**` is followed by `"` (punctuation) and preceded by a word char,
 * so it is not left-flanking, cannot open emphasis, and the asterisks render
 * literally. Pure-CJK content (`中文**加粗**中文`) is unaffected.
 *
 * Fix: insert a zero-width space (U+200B — a format char, neither whitespace
 * nor punctuation under CommonMark) between the delimiter and the adjacent
 * punctuation:
 * - opener: after the opening run, before a punctuation content start
 *   (verified against marked 15: only this makes the opener left-flanking);
 * - closer: between a punctuation content end and the closing run
 *   (the closer then matches marked's `notPunctSpace(**)…(?=notPunctSpace)`).
 *
 * Idempotent: once inserted, the delimiter no longer touches punctuation.
 * Pairing is per delimiter RUN (never across runs), so `**`/`***` and
 * identifiers like `snake_case_name` are left intact.
 */

const FENCE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

const ZWSP = "\u200B";

const DELIM_CHARS = ["*", "_", "~"];

/** Unicode punctuation or symbol (CommonMark "punctuation" for flanking rules). */
function isPunct(ch: string | undefined): boolean {
  return !!ch && /[\p{P}\p{S}]/u.test(ch);
}

/** Letter / digit / CJK — neither whitespace nor punctuation. */
function isWordChar(ch: string | undefined): boolean {
  return !!ch && !/\s/.test(ch) && !isPunct(ch);
}

interface DelimRun {
  start: number;
  end: number;
}

function findRuns(line: string, ch: string): DelimRun[] {
  const runs: DelimRun[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === ch) {
      let j = i + 1;
      while (j < line.length && line[j] === ch) j++;
      runs.push({ start: i, end: j });
      i = j;
    } else {
      i++;
    }
  }
  return runs;
}

/** Pair consecutive runs greedily; insert ZWSP where flanking rules would fail. */
function repairLineForChar(line: string, ch: string): string {
  const runs = findRuns(line, ch);
  if (runs.length < 2) return line;
  const insertPositions: number[] = [];
  for (let k = 0; k + 1 < runs.length; k += 2) {
    const a = runs[k]!;
    const b = runs[k + 1]!;
    const prevA = line[a.start - 1];
    const contentFirst = line[a.end];
    const contentLast = line[b.start - 1];
    const nextB = line[b.end];
    // Opener fails left-flanking: punct right after it, word char right before it.
    if (isPunct(contentFirst) && isWordChar(prevA)) insertPositions.push(a.end);
    // Closer fails right-flanking: punct right before it, word char right after it.
    if (isPunct(contentLast) && isWordChar(nextB)) insertPositions.push(b.start);
  }
  if (insertPositions.length === 0) return line;
  insertPositions.sort((x, y) => x - y);
  let out = "";
  let lastPos = 0;
  for (const pos of insertPositions) {
    out += line.slice(lastPos, pos) + ZWSP;
    lastPos = pos;
  }
  return out + line.slice(lastPos);
}

function repairPlainLine(line: string): string {
  // Skip inline code spans — backtick content must stay verbatim.
  const parts = line.split(/(`[^`\n]+`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i]!;
    for (const ch of DELIM_CHARS) seg = repairLineForChar(seg, ch);
    parts[i] = seg;
  }
  return parts.join("");
}

/** Insert ZWSP so CJK-adjacent emphasis/strikethrough delimiters satisfy flanking rules. */
export function repairCjkEmphasis(md: string): string {
  if (!md.includes("*") && !md.includes("_") && !md.includes("~")) return md;
  const parts = md.split(FENCE_SPLIT);
  return parts
    .map((part, i) => (i % 2 === 1 ? part : part.split("\n").map(repairPlainLine).join("\n")))
    .join("");
}
