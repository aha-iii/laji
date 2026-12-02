import type { RunItem } from "../../shared/model";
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
}

/**
 * Merge reasoning with immediately following interim prose into one “Thought …” row.
 * Each distinct reasoning block stays separate (agent-loop turns must not collapse).
 * Tool lines always split phases.
 */
export function coalesceThoughtPhases(raw: StreamLineData[], opts: CoalesceThoughtOptions = {}): StreamLineData[] {
  const mergeInterim = opts.mergeInterim !== false;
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
      if (buf?.hasReasoning) flush();
      if (!buf) {
        buf = { key: line.key, parts: [], live: line.live, startedAtMs: line.startedAtMs, hasReasoning: false };
      }
      buf.parts.push(line.text);
      buf.hasReasoning = true;
      buf.live = buf.live || line.live;
      if (line.startedAtMs !== undefined) {
        buf.startedAtMs = buf.startedAtMs === undefined ? line.startedAtMs : Math.min(buf.startedAtMs, line.startedAtMs);
      }
      continue;
    }
    if (mergeInterim && line.kind === "interim") {
      if (!buf) {
        buf = { key: line.key, parts: [], live: line.live, startedAtMs: undefined, hasReasoning: false };
      }
      buf.parts.push(line.text);
      buf.live = buf.live || line.live;
      continue;
    }
    if (line.kind === "interim") continue;
    flush();
    out.push(line);
  }
  flush();
  if (out.length > 0) {
    const last = out[out.length - 1]!;
    const liveTail = raw.some(
      (l) => (l.kind === "reasoning" || (mergeInterim && l.kind === "interim")) && l.live,
    );
    if (last.kind === "reasoning" && liveTail) {
      out[out.length - 1] = { ...last, live: true };
    }
  }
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
