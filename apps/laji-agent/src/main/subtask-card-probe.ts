/**
 * TEMP probe — measure the sub-task card's live line (see .laji/scratch/…-subtask-card-probe-*.md).
 *
 * Enabled only when `LAJI_SUBTASK_PROBE` points at an output file, e.g.
 *   $env:LAJI_SUBTASK_PROBE = "$env:TEMP\subtask-card-probe.jsonl"
 *
 * Every mirrored child-run event appends one JSONL sample: per-tool timing plus the label the card
 * derives from the mirrored child timeline. Revert = delete this file and its two call sites in
 * `session.ts`.
 */
import { appendFileSync } from "node:fs";

import { toolCategory } from "@laji/client-core/shared/args";
import { mirroredSubagentRun } from "@laji/client-core/shared/reducer";
import { deriveLiveRunActionFromItems } from "@laji/ui/run-activity.ts";

type ParentState = Parameters<typeof mirroredSubagentRun>[0];

const OUT_PATH = process.env.LAJI_SUBTASK_PROBE?.trim() ?? "";

/** True when the probe has an output file. */
export const probeEnabled = OUT_PATH !== "";

function write(line: Record<string, unknown>): void {
  try {
    appendFileSync(OUT_PATH, `${JSON.stringify(line)}\n`);
  } catch {
    /* the probe must never break a run */
  }
}

/** One sample per mirrored child event; call it after that event has been applied. */
export function captureSubtaskCardProbe(
  parent: ParentState,
  parentRunId: string,
  childRunId: string,
): void {
  if (!probeEnabled) return;
  try {
    const childRun = mirroredSubagentRun(parent, childRunId);
    if (!childRun) return;
    const now = Date.now();
    const tools = childRun.items.flatMap((item) => {
      if (item.kind !== "tool") return [];
      const startedAtMs = item.startedAtMs;
      return [
        {
          id: item.id,
          name: item.toolName,
          cat: toolCategory(item.toolName),
          state: item.state,
          startedAtMs,
          durationMs: item.durationMs,
          /** Running tools keep durationMs at 0, so the observed window is now - startedAtMs. */
          observedMs: item.state === "running" && startedAtMs ? now - startedAtMs : item.durationMs,
        },
      ];
    });
    const tail = childRun.items[childRun.items.length - 1];
    const action = deriveLiveRunActionFromItems(childRun.items, false);
    write({
      t: now,
      parentRunId,
      childRunId,
      status: childRun.status,
      desynced: Boolean(childRun.mirrorDesynced),
      itemCount: childRun.items.length,
      tailKind: tail?.kind ?? null,
      tailState: tail?.kind === "tool" ? tail.state : null,
      tailTool: tail?.kind === "tool" ? tail.toolName : null,
      phase: action?.phase ?? null,
      labelKey: action?.labelKey ?? null,
      tools,
    });
  } catch (err) {
    write({ t: Date.now(), childRunId, error: String(err) });
  }
}
