/**
 * TEMP probe — dump every mirrored child-run event to ndjson (see the sub-agent dup investigation).
 *
 * Enabled only when `LAJI_SUBAGENT_DUMP` points at an output file, e.g.
 *   $env:LAJI_SUBAGENT_DUMP = "$env:TEMP\subagent-event-dump.ndjson"
 *
 * One line per event that lands on the mirrored child stream, plus one `event: "open"` line per
 * daemon stream open. It exists to answer a single question offline: does the same text arrive
 * under two different `seq` values, or does one `seq` arrive twice?
 * Check with: node .laji/scratch/20261006-child-dup-check-1.mjs "$env:TEMP\subagent-event-dump.ndjson"
 *
 * Revert = delete this file and its call sites in `session.ts`.
 */
import { createWriteStream } from "node:fs";
import type { WriteStream } from "node:fs";

import type { RunEvent } from "@laji/client-core/shared/events";

const OUT_PATH = process.env.LAJI_SUBAGENT_DUMP?.trim() ?? "";

/** True when the dump has an output file. Every call site sits behind this, so it costs nothing off. */
export const subagentDumpEnabled = OUT_PATH !== "";

let sink: WriteStream | null = null;

/** Lazily opened append stream: streaming writes, no per-event JSON.parse and no large sync IO. */
function stream(): WriteStream | null {
  if (!subagentDumpEnabled) return null;
  if (sink !== null) return sink;
  try {
    const opened = createWriteStream(OUT_PATH, { flags: "a" });
    opened.on("error", () => {
      sink = null;
    });
    sink = opened;
  } catch {
    sink = null;
  }
  return sink;
}

function write(line: Record<string, unknown>): void {
  try {
    stream()?.write(`${JSON.stringify(line)}\n`);
  } catch {
    /* the probe must never break a run */
  }
}

/** Text carried by the two kinds that render as streamed prose; every other kind records "". */
export function capturedEventText(ev: RunEvent): string {
  return ev.kind === "delta" || ev.kind === "reasoning" ? ev.text : "";
}

/** One line per daemon stream open for a mirrored child run; `afterSeq` is the resume cursor used. */
export function dumpSubagentStreamOpen(runId: string, parentRunId: string, afterSeq: number): void {
  write({ event: "open", runId, parentRunId, afterSeq, tsMs: Date.now() });
}

export interface SubagentEventDump {
  runId: string;
  parentRunId: string;
  seq: number;
  kind: string;
  /** `delta` / `reasoning` prose, "" for every other kind. */
  text: string;
  /** Raw proto `oneof` member name; "" when the decoder did not report one. */
  payloadName: string;
  /** The child run view's watermark before this event was applied. */
  lastSeqBefore: number;
  /** True when the event was forwarded to the renderer. */
  focused: boolean;
  tsMs: number;
}

/** One line per mirrored child event; call it after the event has been applied to the timeline. */
export function dumpSubagentEvent(line: SubagentEventDump): void {
  write({
    runId: line.runId,
    parentRunId: line.parentRunId,
    seq: line.seq,
    kind: line.kind,
    text: line.text,
    payloadName: line.payloadName,
    lastSeqBefore: line.lastSeqBefore,
    focused: line.focused,
    tsMs: line.tsMs,
  });
}
