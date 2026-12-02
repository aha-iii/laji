/** Word-level segments for inline diff highlighting (paired −/+ lines). */

export interface WordDiffSegment {
  text: string;
  /** True when this token differs from the paired add/del line. */
  highlight: boolean;
}

export interface WordDiffDisplayLine {
  kind: "add" | "del" | "context";
  text: string;
  segments?: WordDiffSegment[];
}

/** Split a line into whitespace runs and non-whitespace tokens (order preserved). */
export function tokenizeDiffWords(line: string): string[] {
  if (line === "") return [];
  return line.match(/(\s+|[^\s]+)/g) ?? [];
}

function mergeSegments(segments: WordDiffSegment[]): WordDiffSegment[] {
  if (segments.length === 0) return [];
  const out: WordDiffSegment[] = [{ ...segments[0]! }];
  for (let i = 1; i < segments.length; i++) {
    const s = segments[i]!;
    const last = out[out.length - 1]!;
    if (last.highlight === s.highlight) {
      last.text += s.text;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

function tokenizeDiffChars(text: string): string[] {
  return [...text];
}

/** LCS diff on arbitrary token slices (words or characters). */
function diffTokenPair(
  oldTokens: string[],
  newTokens: string[],
): { oldSegments: WordDiffSegment[]; newSegments: WordDiffSegment[] } {

  if (oldTokens.length === 0 && newTokens.length === 0) {
    return { oldSegments: [], newSegments: [] };
  }
  if (oldTokens.length === 0) {
    return { oldSegments: [], newSegments: mergeSegments(newTokens.map((t) => ({ text: t, highlight: true }))) };
  }
  if (newTokens.length === 0) {
    return { oldSegments: mergeSegments(oldTokens.map((t) => ({ text: t, highlight: true }))), newSegments: [] };
  }

  const m = oldTokens.length;
  const n = newTokens.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldTokens[i - 1] === newTokens[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  const oldRev: WordDiffSegment[] = [];
  const newRev: WordDiffSegment[] = [];
  let i = m;
  let j = n;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldTokens[i - 1] === newTokens[j - 1]) {
      oldRev.push({ text: oldTokens[i - 1]!, highlight: false });
      newRev.push({ text: newTokens[j - 1]!, highlight: false });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      newRev.push({ text: newTokens[j - 1]!, highlight: true });
      j -= 1;
    } else {
      oldRev.push({ text: oldTokens[i - 1]!, highlight: true });
      i -= 1;
    }
  }

  oldRev.reverse();
  newRev.reverse();

  return {
    oldSegments: mergeSegments(oldRev),
    newSegments: mergeSegments(newRev),
  };
}

/** LCS word diff between two single-line texts. */
export function diffWordPair(
  oldText: string,
  newText: string,
): { oldSegments: WordDiffSegment[]; newSegments: WordDiffSegment[] } {
  return diffTokenPair(tokenizeDiffWords(oldText), tokenizeDiffWords(newText));
}

/** LCS character diff — for single-token lines (e.g. comment opener suffix edits). */
export function diffCharPair(
  oldText: string,
  newText: string,
): { oldSegments: WordDiffSegment[]; newSegments: WordDiffSegment[] } {
  return diffTokenPair(tokenizeDiffChars(oldText), tokenizeDiffChars(newText));
}

/**
 * Word diff for spaced prose; character diff when each side is one non-whitespace token
 * (e.g. comment opener edits) so only the inserted suffix is highlighted.
 */
export function diffInlinePair(
  oldText: string,
  newText: string,
): { oldSegments: WordDiffSegment[]; newSegments: WordDiffSegment[] } {
  if (oldText === newText) {
    return {
      oldSegments: [{ text: oldText, highlight: false }],
      newSegments: [{ text: newText, highlight: false }],
    };
  }

  const oldTokens = tokenizeDiffWords(oldText);
  const newTokens = tokenizeDiffWords(newText);
  const singleTokenLine =
    oldTokens.length === 1 &&
    newTokens.length === 1 &&
    oldTokens[0] === oldText &&
    newTokens[0] === newText;

  if (singleTokenLine) {
    return diffCharPair(oldText, newText);
  }

  return diffWordPair(oldText, newText);
}

/**
 * Attach word-level highlight segments to consecutive del/add pairs.
 * Pure add/del/context lines are left unchanged (line background only).
 */
export function applyWordHighlightsToLines<T extends WordDiffDisplayLine>(lines: T[]): T[] {
  const out: T[] = [];
  let i = 0;

  while (i < lines.length) {
    const cur = lines[i]!;
    const next = lines[i + 1];

    if (cur.kind === "del" && next?.kind === "add") {
      const { oldSegments, newSegments } = diffInlinePair(cur.text, next.text);
      out.push({ ...cur, segments: oldSegments });
      out.push({ ...next, segments: newSegments });
      i += 2;
      continue;
    }

    out.push(cur);
    i += 1;
  }

  return out;
}
