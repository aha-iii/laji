import type { StreamLineData } from "./activity-stream-group";
import { buildHarnessStreamModel } from "./harness-stream-kind";
import { exploreStepLabel } from "./stream-tool-labels";

type StreamTranslate = (key: string, vars?: Record<string, string | number>) => string;

/** One-line harness preview for collapsed Explore summary (matches in-group step row). */
export function exploreStepTailOneLine(line: StreamLineData | undefined, t: StreamTranslate): string {
  if (!line) return "";
  const model = buildHarnessStreamModel(line, t, {
    trailLive: line.kind === "tool-plain",
  });
  if (model) {
    let text = model.tagLabel;
    text += " ·";
    if (model.verb) text += ` ${model.verb}`;
    if (model.name) text += ` ${model.name}`;
    if (model.meta) text += ` ${model.meta}`;
    text = text.trim();
    return text.length > 160 ? `${text.slice(0, 157)}…` : text;
  }
  const fallback = exploreStepLabel(line, t).replace(/`/g, "").replace(/L(\d+)-(\d+)/g, "L$1–$2");
  return fallback.length > 160 ? `${fallback.slice(0, 157)}…` : fallback;
}

/** Prefer the step that is executing; otherwise the trailing step in the batch. */
export function exploreTailSourceLine(lines: StreamLineData[]): StreamLineData | undefined {
  if (lines.length === 0) return undefined;
  return lines.find((l) => l.kind === "tool-running") ?? lines[lines.length - 1];
}
