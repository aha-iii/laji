/** Parse ```flow block body into scannable step lines. */

export type FlowLayout = "steps" | "pill" | "compare";

export type FlowStepLine =
  | { type: "title"; body: string }
  | { type: "step"; marker?: string; body: string; hint?: string }
  | { type: "continue"; body: string }
  | { type: "separator" };

const CIRCLED = /^([①②③④⑤⑥⑦⑧⑨⑩⑪⑫])\s*/;
const ARROW = /^→\s*/;
const HINT_SPLIT = /\s*(←.+|<-\s*.+)$/;
const SEPARATOR = /^[↓⬇]\s*$/;

function isStepLine(line: string): boolean {
  const t = line.trimStart();
  return CIRCLED.test(t) || ARROW.test(t);
}

/** `①` / `→` on its own line: body is the following unmarked prose. */
function takeOrphanStepBody(rawLines: string[], start: number): { body: string; end: number } {
  let i = start;
  while (i < rawLines.length && rawLines[i]!.trim() === "") i++;
  if (i >= rawLines.length) return { body: "", end: start };
  const nxt = rawLines[i]!;
  if (isSeparatorLine(nxt) || isStepLine(nxt)) return { body: "", end: start };
  return { body: nxt.trim(), end: i };
}

function isContinueLine(line: string): boolean {
  const t = line.trim();
  return /^\s{2,}|\t/.test(line) || /^https?:\/\//i.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t);
}

function isSeparatorLine(line: string): boolean {
  return SEPARATOR.test(line.trim());
}

function looksLikeFlowTitle(line: string): boolean {
  return /一图流|（简化）|简化流程|flow overview/i.test(line.trim());
}

/** Box-drawing tree (├─ └─) — render as diagram code block, not step flow. */
export function looksLikeTextTree(text: string): boolean {
  return /[├└│─┴┬┤]/.test(text);
}

/** Red/green before-after strips: `- UI → DB` / `+ UI → API → Store`. */
export function looksLikeFlowCompare(text: string): boolean {
  const lines = text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  let hasOld = false;
  let hasNew = false;
  for (const line of lines) {
    if (/^[-−－]\s?.+/.test(line)) hasOld = true;
    if (/^[+＋]\s?.+/.test(line)) hasNew = true;
  }
  return hasOld && hasNew;
}

/** Single-line (or multi-line) arrow chain pill: `UI → API → Store`. */
export function looksLikeArrowPill(text: string): boolean {
  if (looksLikeTextTree(text) || looksLikeFlowCompare(text)) return false;
  const lines = text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !isSeparatorLine(l));
  if (lines.length === 0) return false;
  if (lines.some((l) => CIRCLED.test(l) || isContinueLine(l))) return false;
  if (lines.some((l) => looksLikeFlowTitle(l))) return false;
  return lines.every((l) => (l.match(/(?:→|->)/g) ?? []).length >= 1);
}

export function detectFlowLayout(text: string): FlowLayout {
  if (looksLikeFlowCompare(text)) return "compare";
  if (looksLikeArrowPill(text)) return "pill";
  return "steps";
}

export function parseFlowCompare(text: string): { oldLines: string[]; newLines: string[] } {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const oldMatch = line.match(/^[-−－]\s?(.*)$/);
    const newMatch = line.match(/^[+＋]\s?(.*)$/);
    if (oldMatch) oldLines.push(oldMatch[1]!.trim());
    if (newMatch) newLines.push(newMatch[1]!.trim());
  }
  return { oldLines, newLines };
}

/** Split `A → B → C` into segments for pill rendering. */
export function splitArrowChain(line: string): string[] {
  return line
    .split(/\s*(?:→|->)\s*/u)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

export function arrowPillLines(text: string): string[] {
  return text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !isSeparatorLine(l));
}

/** Heuristic: plain ```text blocks that look like multi-step flow diagrams. */
export function looksLikeFlowText(text: string): boolean {
  if (looksLikeTextTree(text) || looksLikeFlowCompare(text) || looksLikeArrowPill(text)) return false;
  const lines = text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !isSeparatorLine(l));
  if (lines.length < 2) return false;

  let signals = 0;
  for (const line of lines) {
    if (CIRCLED.test(line) || ARROW.test(line)) signals += 1;
    if (/\s→\s/.test(line)) signals += 1;
    if (HINT_SPLIT.test(line)) signals += 1;
    if (/一图流|流程|OAuth|redirect_uri|state=/.test(line)) signals += 1;
  }
  const sepCount = text.split("\n").filter((l) => isSeparatorLine(l)).length;
  return signals >= 2 || (signals >= 1 && sepCount >= 1);
}

export function parseFlowSteps(text: string): FlowStepLine[] {
  const rawLines = text.trimEnd().split("\n");
  const out: FlowStepLine[] = [];
  let i = 0;

  while (i < rawLines.length && rawLines[i]!.trim() === "") i++;

  if (i < rawLines.length && looksLikeFlowTitle(rawLines[i]!)) {
    out.push({ type: "title", body: rawLines[i]!.trim() });
    i++;
  } else if (
    i < rawLines.length &&
    !isStepLine(rawLines[i]!) &&
    !isContinueLine(rawLines[i]!) &&
    !isSeparatorLine(rawLines[i]!) &&
    rawLines[i + 1] !== undefined &&
    (isStepLine(rawLines[i + 1]!) || isSeparatorLine(rawLines[i + 1]!))
  ) {
    out.push({ type: "title", body: rawLines[i]!.trim() });
    i++;
  }

  for (; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (raw.trim() === "") continue;

    if (isSeparatorLine(raw)) {
      out.push({ type: "separator" });
      continue;
    }

    if (isContinueLine(raw)) {
      out.push({ type: "continue", body: raw.trim() });
      continue;
    }

    let line = raw.trimStart();
    let marker: string | undefined;

    const circled = line.match(CIRCLED);
    if (circled) {
      marker = circled[1];
      line = line.replace(CIRCLED, "");
    } else if (ARROW.test(line)) {
      marker = "→";
      line = line.replace(ARROW, "");
    }

    if (!line.trim() && marker) {
      const taken = takeOrphanStepBody(rawLines, i + 1);
      line = taken.body;
      i = taken.end;
    }

    let hint: string | undefined;
    const hintMatch = line.match(HINT_SPLIT);
    if (hintMatch?.index !== undefined) {
      hint = hintMatch[1]!.trim();
      line = line.slice(0, hintMatch.index).trim();
    }

    out.push({ type: "step", marker, body: line.trim(), hint });

    while (i + 1 < rawLines.length) {
      const nxt = rawLines[i + 1]!;
      if (nxt.trim() === "") break;
      if (isSeparatorLine(nxt) || isStepLine(nxt)) break;
      if (!isContinueLine(nxt) && marker === undefined) break;
      out.push({ type: "continue", body: nxt.trim() });
      i++;
    }
  }

  return out;
}

/** Split inline prose into plain text vs monospace spans (URLs, paths, backticks). */
export type FlowInlinePart = { kind: "text"; value: string } | { kind: "code"; value: string };

const INLINE_CODE =
  /(`[^`]+`|\bhttps?:\/\/[^\s)]+|(?:workbuddy|cursor):\/\/[^\s)]+|\/[\w./-]+\.(?:html|json|tsx?|jsx?|rs|go|java|yaml|yml|toml|sh)\b|[A-Za-z]:\\[^\s)]+|\/oauth\/[\w./-]+)/g;

export function splitFlowInline(text: string): FlowInlinePart[] {
  const parts: FlowInlinePart[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  INLINE_CODE.lastIndex = 0;
  while ((m = INLINE_CODE.exec(text)) !== null) {
    if (m.index > last) parts.push({ kind: "text", value: text.slice(last, m.index) });
    let v = m[0]!;
    if (v.startsWith("`") && v.endsWith("`")) v = v.slice(1, -1);
    parts.push({ kind: "code", value: v });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", value: text.slice(last) });
  if (parts.length === 0) parts.push({ kind: "text", value: text });
  return parts;
}
