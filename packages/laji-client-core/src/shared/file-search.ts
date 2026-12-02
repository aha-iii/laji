// Fuzzy ranking for the `@` file picker. Subsequence matching over the
// workspace-relative path with bonuses for basename hits and segment starts;
// no external dependency so the same code runs in tests, the desktop main
// process and the VS Code extension host.

export interface FileMatch {
  path: string;
  score: number;
}

const BASENAME_BONUS = 40;
const SEGMENT_START_BONUS = 12;
const CONSECUTIVE_BONUS = 6;
const EXACT_BASENAME_BONUS = 80;
/** Long paths rank lower than short ones with the same hits. */
const LENGTH_PENALTY_PER_CHAR = 0.05;

/** Score a query against one path; null when the query is not a subsequence of the path (case-insensitive). */
export function fuzzyScore(query: string, path: string): number | null {
  const q = query.toLowerCase();
  if (q === "") return 0;
  const p = path.toLowerCase();
  const slash = p.lastIndexOf("/");
  const basenameStart = slash + 1;
  const basename = p.slice(basenameStart);
  if (basename === q) return EXACT_BASENAME_BONUS + BASENAME_BONUS * q.length;

  let score = 0;
  let qi = 0;
  let lastHit = -2;
  for (let pi = 0; pi < p.length && qi < q.length; pi += 1) {
    if (p[pi] !== q[qi]) continue;
    let gain = 1;
    if (pi >= basenameStart) gain += BASENAME_BONUS / q.length;
    if (pi === 0 || p[pi - 1] === "/" || p[pi - 1] === "." || p[pi - 1] === "_" || p[pi - 1] === "-") gain += SEGMENT_START_BONUS;
    if (pi === lastHit + 1) gain += CONSECUTIVE_BONUS;
    score += gain;
    lastHit = pi;
    qi += 1;
  }
  if (qi < q.length) return null;
  return score - p.length * LENGTH_PENALTY_PER_CHAR;
}

/** Best `limit` matches, highest score first; ties break on shorter then lexicographic path. */
export function rankFiles(paths: readonly string[], query: string, limit: number): FileMatch[] {
  const out: FileMatch[] = [];
  for (const path of paths) {
    const score = fuzzyScore(query, path);
    if (score !== null) out.push({ path, score });
  }
  out.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return out.slice(0, Math.max(0, limit));
}
