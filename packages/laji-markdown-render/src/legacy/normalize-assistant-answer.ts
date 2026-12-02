/** Pre-process assistant Markdown: auto-wrap flow diagrams the model forgot to fence. */

import { looksLikeFlowText } from "./parse-flow";

const SECTION_HEADER =
  /^\s*\*\*(结论|所以：?|操作步骤|验证|流程|步骤|对比|架构|转发细节|运行与配置|给用户)\*?/;
const FLOW_SECTION_HEADER = /^\s*\*\*(操作步骤|验证|流程|步骤)\*\*/;
const CIRCLED = /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]/;
const ARROW_STEP = /^→(\s|$)/;
const FLOW_SEP = /^[↓⬇]\s*$/;
const FLOW_STOP = /^\s*(\*\*.+\*\*|#{1,6}\s|\|)/;

const FENCE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

export interface NormalizeAnswerOptions {
  /** When true, skip wrapping incomplete trailing flow blocks. */
  streaming?: boolean;
}

/** Normalize model answer text before segment split / render. */
export function normalizeAssistantAnswer(text: string, opts: NormalizeAnswerOptions = {}): string {
  if (!text.trim()) return text;
  const parts = text.split(FENCE_SPLIT);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : normalizePlainSegment(part, opts)))
    .join("");
}

function normalizePlainSegment(text: string, opts: NormalizeAnswerOptions): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (SECTION_HEADER.test(line)) {
      out.push(line);
      i++;
      if (FLOW_SECTION_HEADER.test(line.trim())) {
        const { block, next } = collectFlowBlock(lines, i, opts);
        if (block.length > 0) {
          out.push(wrapFlowBlock(block));
          i = next;
          continue;
        }
      }
      continue;
    }

    if (line.trim() === "") {
      out.push(line);
      i++;
      continue;
    }

    const { block, next } = collectFlowBlock(lines, i, opts);
    if (block.length > 0 && looksLikeFlowBlock(block)) {
      out.push(wrapFlowBlock(block));
      i = next;
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join("\n");
}

function collectFlowBlock(
  lines: string[],
  start: number,
  opts: NormalizeAnswerOptions,
): { block: string[]; next: number } {
  const block: string[] = [];
  let i = start;
  let blankRun = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (SECTION_HEADER.test(raw) || FLOW_STOP.test(raw)) break;

    if (trimmed === "") {
      blankRun++;
      if (blankRun >= 2) break;
      if (block.length > 0) block.push(raw);
      i++;
      continue;
    }
    blankRun = 0;

    if (block.length === 0 && !isFlowLine(raw) && !isFlowContinuation(raw, block)) {
      const nxt = lines[i + 1]?.trim() ?? "";
      if (nxt && (CIRCLED.test(nxt) || ARROW_STEP.test(nxt) || FLOW_SEP.test(nxt))) {
        block.push(raw);
        i++;
        continue;
      }
      break;
    }

    if (block.length > 0 && !isFlowLine(raw) && !isFlowContinuation(raw, block)) {
      break;
    }

    block.push(raw);
    i++;
  }

  while (block.length > 0 && block[block.length - 1]?.trim() === "") {
    block.pop();
  }

  if (opts.streaming && block.length > 0 && !isFlowBlockComplete(block)) {
    return { block: [], next: start };
  }

  if (!looksLikeFlowBlock(block)) {
    return { block: [], next: start };
  }

  return { block, next: i };
}

function isFlowLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (CIRCLED.test(t) || ARROW_STEP.test(t) || FLOW_SEP.test(t)) return true;
  if (looksLikeFlowTitle(t)) return true;
  return false;
}

function isFlowContinuation(line: string, block: string[]): boolean {
  const t = line.trim();
  if (!t || FLOW_STOP.test(line)) return false;
  if (/^\s{2,}|\t/.test(line) || /^https?:\/\//i.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    return true;
  }
  if (CIRCLED.test(t) || ARROW_STEP.test(t) || FLOW_SEP.test(t)) return false;
  const prev = [...block].reverse().find((l) => l.trim() !== "")?.trim() ?? "";
  return CIRCLED.test(prev) || ARROW_STEP.test(prev) || FLOW_SEP.test(prev) || looksLikeFlowTitle(prev);
}

function looksLikeFlowTitle(line: string): boolean {
  const t = line.trim();
  if (CIRCLED.test(t) || ARROW_STEP.test(t) || FLOW_SEP.test(t)) {
    return false;
  }
  return /一图流|（简化）|简化流程|flow overview/i.test(t);
}

function looksLikeFlowBlock(lines: string[]): boolean {
  if (lines.length < 2) return false;
  const body = lines.join("\n");
  if (looksLikeFlowText(body)) return true;

  let steps = 0;
  let seps = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (CIRCLED.test(t) || ARROW_STEP.test(t)) steps++;
    if (FLOW_SEP.test(t)) seps++;
  }
  return steps >= 2 && seps >= 1;
}

function isFlowBlockComplete(block: string[]): boolean {
  const last = [...block].reverse().find((l) => l.trim() !== "")?.trim() ?? "";
  if (!last) return false;
  return CIRCLED.test(last) || ARROW_STEP.test(last) || FLOW_SEP.test(last) || last.includes("←") || last.includes("<-");
}

function wrapFlowBlock(lines: string[]): string {
  return ["```flow", ...lines, "```"].join("\n");
}

/** Remove leading **结论** / **操作步骤** / **验证** blocks from thought/interim prose (model slip). */
const MID_RUN_LEAD_SECTION =
  /^\s*\*\*(结论|所以：?|操作步骤|验证)\*\*\s*\r?\n(?:(?:[-*•].+\r?\n?)+|(?:\d+[.)]\s.+\r?\n?)+)/;

export function stripMidRunReportSkeleton(text: string): string {
  let out = text.trimStart();
  for (;;) {
    const m = out.match(MID_RUN_LEAD_SECTION);
    if (!m || m.index !== 0) break;
    out = out.slice(m[0].length).trimStart();
  }
  return out;
}
