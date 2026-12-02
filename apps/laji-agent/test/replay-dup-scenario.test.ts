import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { normalizeRunEvent } from "@laji/client-core/shared/events";
import { reduceConversation } from "@laji/client-core/shared/reducer";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import type { RunEvent } from "@laji/client-core/shared/events";

function toProto(p: Record<string, unknown>): Record<string, unknown> {
  const type = p.type as string;
  switch (type) {
    case "assistant_delta":
      return { assistant_delta: { text_delta: p.text, kind: p.kind } };
    case "tool_started":
      return { tool_started: { call_id: p.call_id, tool_name: p.tool, arguments_json: p.args, preview: p.preview ?? "" } };
    case "tool_finished":
      return { tool_finished: { call_id: p.call_id, ok: p.ok, output: p.output ?? "", output_bytes: p.bytes ?? 0, duration_ms: p.ms ?? 0 } };
    case "tool_output_delta":
      return { tool_output_delta: { call_id: p.call_id, text_delta: p.text_delta ?? p.text ?? "" } };
    case "tool_progress":
      return { tool_progress: { call_id: p.call_id, phase: p.phase, detail: p.detail, done: p.done, total: p.total } };
    case "status":
      return { status_changed: { status: ["RUN_STATUS_CREATED","RUN_STATUS_EXECUTING","RUN_STATUS_AWAITING_APPROVAL","RUN_STATUS_COMPLETED","RUN_STATUS_FAILED","RUN_STATUS_CANCELLED"][p.status as number] ?? p.status } };
    default:
      return { [type]: p };
  }
}

interface Row { seq: number; ts: number; payload: Record<string, unknown> }
const RUN = "d5f32ff2";

function seedRun(): ReturnType<typeof reduceConversation> {
  return reduceConversation(EMPTY_CONVERSATION, {
    type: "runCreated",
    run: {
      runId: RUN, prompt: "x", parentRunId: null, mode: null, modelId: null,
      explicitPaths: [], openFilesCount: 0, selection: null, createdAtMs: 0, replay: false,
    },
    status: "executing",
  } as never);
}

function replay(rows: Row[], conv: ReturnType<typeof reduceConversation>): ReturnType<typeof reduceConversation> {
  let c = conv;
  for (const row of rows) {
    const ev: RunEvent | null = normalizeRunEvent({ event_seq: row.seq, timestamp_ms: row.ts, ...toProto(row.payload) } as never);
    if (!ev) continue;
    c = reduceConversation(c, { type: "runEvent", runId: RUN, event: ev });
  }
  return c;
}

function tailItems(conv: ReturnType<typeof reduceConversation>, n: number): string[] {
  const run = conv.runs.find((r) => r.runId === RUN)!;
  return run.items.slice(-n).map((i) => {
    if (i.kind === "reasoning") return `reasoning[${(i as { text: string }).text.length}]: ${(i as { text: string }).text.slice(0, 40)}`;
    if (i.kind === "assistant") return `assistant[${(i as { text: string }).text.length}]: ${(i as { text: string }).text.slice(0, 40)}`;
    if (i.kind === "tool") return `tool[${(i as { callId: string }).callId.slice(-8)}]`;
    return `item(${i.kind})`;
  });
}

const EVENTS_PATH = 'D:/workspace/waf/.workbuddy/scratch/20261005-d5f32ff2-events.json';
const hasEvents = existsSync(EVENTS_PATH);
const d = hasEvents ? describe : describe.skip;
d("replay duplication scenario", () => {
  const rows: Row[] = JSON.parse(
    hasEvents ? readFileSync(EVENTS_PATH, "utf-8") : "[]",
  );

  it("scenario C: re-replay from 0 onto existing items (no reset)", () => {
    // reduce up to just after the write FAIL (seq 6210), then re-replay EVERYTHING from 0
    const cut = rows.filter((r) => r.seq <= 6211);
    const conv1 = replay(cut, seedRun());
    const conv2 = replay(rows, conv1); // duplicated delivery from 0
    console.log("=== scenario C tail items ===");
    for (const l of tailItems(conv2, 10)) console.log("  ", l);
    const run = conv2.runs.find((r) => r.runId === RUN)!;
    const texts = run.items.filter((i) => i.kind === "assistant") as { text: string }[];
    const dup = texts.filter((t) => t.text.startsWith("证据足够")).length;
    console.log("证据足够 blocks:", dup);
    expect(dup).toBeGreaterThan(0);
  });
});
