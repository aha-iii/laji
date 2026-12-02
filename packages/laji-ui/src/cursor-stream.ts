import type { RunItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "./activity-stream-group";

/** Latin whitespace tokens plus CJK characters (Han has no word spaces). */
export function countThoughtUnits(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length;
  const latin = trimmed
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
  return latin + cjk;
}

type ThoughtBuf = { key: string; parts: string[]; live: boolean; startedAtMs?: number; hasReasoning: boolean };

export interface CoalesceThoughtOptions {
  /** When false, drop interim assistant prose from the timeline (Cursor skin). */
  mergeInterim?: boolean;
  /**
   * Give interim assistant prose its own row (rendered as a `Note` step) instead of folding it
   * into the Thought row. Default false keeps the historical merge/drop behaviour.
   */
  interimOwnRow?: boolean;
}

/**
 * Merge reasoning with immediately following interim prose into one “Thought …” row.
 * Each distinct reasoning block stays separate (agent-loop turns must not collapse).
 * Tool lines always split phases.
 * With `interimOwnRow`, interim prose is never folded into the Thought row — it keeps its own
 * row so assistant text (draft/answer) never shows up under the `Think` label.
 */
export function coalesceThoughtPhases(raw: StreamLineData[], opts: CoalesceThoughtOptions = {}): StreamLineData[] {
  const mergeInterim = opts.mergeInterim !== false;
  const interimOwnRow = opts.interimOwnRow === true;
  const out: StreamLineData[] = [];
  let buf: ThoughtBuf | null = null;

  const flush = () => {
    if (!buf) return;
    const text = buf.parts.join("\n\n").trim();
    const startedAtMs = buf.startedAtMs;
    const wasLive = buf.live;
    const key = buf.key;
    buf = null;
    if (!text) return;
    const words = countThoughtUnits(text);
    if (words === 0) return;
    out.push({ key, kind: "reasoning", words, text, live: wasLive, startedAtMs });
  };

  for (const line of raw) {
    if (line.kind === "reasoning") {
      if (buf) flush();
      buf = { key: line.key, parts: [], live: line.live, startedAtMs: line.startedAtMs, hasReasoning: false };
      buf.parts.push(line.text);
      buf.hasReasoning = true;
      buf.live = buf.live || line.live;
      if (line.startedAtMs !== undefined) {
        buf.startedAtMs = line.startedAtMs;
      }
      continue;
    }
    if (line.kind === "interim") {
      if (interimOwnRow) {
        flush();
        out.push(line);
        continue;
      }
      if (mergeInterim) {
        if (!buf) {
          buf = { key: line.key, parts: [], live: line.live, startedAtMs: undefined, hasReasoning: false };
        }
        buf.parts.push(line.text);
        buf.live = buf.live || line.live;
      }
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

/** Attach wall-clock duration to completed thought rows (“Thought for 1s”). */
export function finalizeThoughtDurations(lines: StreamLineData[], items: RunItem[], now: number): StreamLineData[] {
  return lines.map((line) => {
    if (line.kind !== "reasoning" || line.live || line.startedAtMs === undefined) return line;
    const start = line.startedAtMs;
    let startIdx = items.findIndex((it) => it.kind === "reasoning" && it.startedAtMs === start);
    let endMs: number | null = null;
    for (let i = Math.max(0, startIdx); i < items.length; i++) {
      const it = items[i]!;
      if (i > startIdx && it.kind === "reasoning") break;
      // 推理段收口标记比「下一个工具」更精确：它一到就能定出耗时，不必等 ToolCallStarted。
      if (it.kind === "reasoningFinished") {
        endMs = it.endedAtMs;
        break;
      }
      if (it.kind === "tool") {
        endMs = it.startedAtMs;
        break;
      }
    }
    if (endMs === null) return line;
    const durationMs = Math.max(0, endMs - start);
    return durationMs > 0 ? { ...line, durationMs } : line;
  });
}

export function countToolItems(items: RunItem[]): number {
  return items.filter((i) => i.kind === "tool").length;
}
