/**
 * Model-authored mermaid fails to parse in avoidable ways. The observed killer:
 * `` A["`some/path.md`<br/>suffix"] `` — a backtick pair (markdown-string syntax)
 * mixed with `<br/>` inside the same quoted label trips the flowchart lexer and
 * kills the whole diagram ("Lexical error"). Stripping backticks inside every
 * double-quoted string is always safe: markdown-string labels degrade to plain
 * text, plain labels are untouched.
 */

/** Remove backticks inside double-quoted mermaid strings. */
export function stripBackticksInsideQuotes(source: string): string {
  return source.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => quoted.replace(/`/g, ""));
}

/**
 * Candidate sources for rendering: the original first (so valid markdown-string
 * styling keeps working), then repaired variants. Deduplicated.
 */
export function mermaidRenderCandidates(source: string): string[] {
  const repaired = stripBackticksInsideQuotes(source);
  return repaired === source ? [source] : [source, repaired];
}
