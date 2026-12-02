import type { AssistantItem, RunItem } from "../shared/model";

export type TimelineSegment =
  | { kind: "stream"; items: RunItem[] }
  | { kind: "answer"; item: AssistantItem };

/** Final answer only when the run has finished; in-progress prose stays in the activity stream. */
export function shouldShowFinalAnswer(
  items: RunItem[],
  finalAssistantId: string | null,
  terminal: boolean,
): boolean {
  if (!finalAssistantId) return false;
  const idx = items.findIndex((i) => i.kind === "assistant" && i.id === finalAssistantId);
  if (idx < 0) return false;
  const answer = items[idx] as AssistantItem;
  if (/^\[System:\s*Empty message content saniti[sz]ed to satisfy protocol\]$/i.test(answer.text.trim())) {
    return false;
  }
  // While the run is still going, assistant deltas are interim planning → “Thought …” rows.
  if (!terminal) return false;
  return true;
}

/** Interleave stream steps and the final answer in daemon event order. */
export function buildTimelineSegments(
  items: RunItem[],
  finalAssistantId: string | null,
  showFinalAnswer: boolean,
): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let buf: RunItem[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    segments.push({ kind: "stream", items: buf });
    buf = [];
  };

  for (const item of items) {
    if (item.kind === "assistant" && item.id === finalAssistantId) {
      flush();
      if (showFinalAnswer) {
        segments.push({ kind: "answer", item });
      } else {
        // Keep in the activity stream (merged into “Thought …” or shown after tools).
        buf.push(item);
      }
      continue;
    }
    buf.push(item);
  }
  flush();

  const merged: TimelineSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (seg.kind === "stream" && prev?.kind === "stream") {
      prev.items.push(...seg.items);
    } else {
      merged.push(seg);
    }
  }
  return merged;
}
