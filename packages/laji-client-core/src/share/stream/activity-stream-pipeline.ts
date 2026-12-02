import { groupFileExploreLines, type StreamBlock } from "./activity-stream-group";
import { buildStreamLines } from "./activity-stream-lines";
import { coalesceThoughtPhases, finalizeThoughtDurations } from "./cursor-stream";
import type { RunItem } from "../../shared/model";

export interface ActivityStreamPipelineOptions {
  /** Flat read/search rows (no “Explored …” fold). Default false (Cursor collapsible group). */
  flatExplore?: boolean;
  /** Keep interim assistant prose in the thought row. Default follows flatExplore. */
  mergeInterim?: boolean;
  /** Final answer bubble owns the last assistant message; omit it from the stream timeline. */
  omitFinalAssistant?: boolean;
}

/** Full activity stream pipeline: items → coalesced thought phases → explore groups. */
export function buildActivityStreamBlocks(
  items: RunItem[],
  now: number,
  finalAssistantId: string | null,
  t: (key: string, vars?: Record<string, string | number>) => string,
  tn: (key: string, n: number) => string,
  opts: ActivityStreamPipelineOptions = {},
): StreamBlock[] {
  const flatExplore = opts.flatExplore ?? false;
  /** Decouple from flatExplore — interim prose must stay visible between tool steps. */
  const mergeInterim = opts.mergeInterim ?? true;
  const omitFinalAssistant = opts.omitFinalAssistant ?? false;
  const raw = buildStreamLines(items, now, finalAssistantId, t, tn, { omitFinalAssistant });
  const merged = coalesceThoughtPhases(raw, { mergeInterim });
  const lines = finalizeThoughtDurations(merged, items, now);
  return groupFileExploreLines(lines, { flatExplore });
}
