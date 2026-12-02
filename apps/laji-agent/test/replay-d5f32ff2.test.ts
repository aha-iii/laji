import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { normalizeRunEvent } from "@laji/client-core/shared/events";
import { reduceConversation } from "@laji/client-core/shared/reducer";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import type { RunEvent } from "@laji/client-core/shared/events";

/** Map a daemon run_events payload (DB log shape) to the proto-ish shape normalizeRunEvent expects. */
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

const EVENTS_PATH = 'D:/workspace/waf/.workbuddy/scratch/20261005-d5f32ff2-events.json';
const hasEvents = existsSync(EVENTS_PATH);
const d = hasEvents ? describe : describe.skip;
d("replay d5f32ff2 (subagent 'The' + duplicated text)", () => {
  const rows: Row[] = JSON.parse(
    hasEvents ? readFileSync(EVENTS_PATH, "utf-8") : "[]",
  );

  it("reduces to reasoning items with FULL text", () => {
    const runId = "d5f32ff2";
    let conv = reduceConversation(EMPTY_CONVERSATION, {
      type: "runCreated",
      run: {
        runId, prompt: "x", parentRunId: null, mode: null, modelId: null,
        explicitPaths: [], openFilesCount: 0, selection: null, createdAtMs: 0, replay: false,
      },
      status: "executing",
    } as never);
    let dropped = 0;
    for (const row of rows) {
      const ev: RunEvent | null = normalizeRunEvent({ event_seq: row.seq, timestamp_ms: row.ts, ...toProto(row.payload) } as never);
      if (!ev) { dropped += 1; continue; }
      conv = reduceConversation(conv, { type: "runEvent", runId, event: ev });
    }
    const run = conv.runs.find((r) => r.runId === runId);
    expect(run).toBeDefined();
    const reasoning = run!.items.filter((i) => i.kind === "reasoning") as { text: string }[];
    console.log("reasoning blocks:", reasoning.length, "dropped events:", dropped);
    for (const r of reasoning) {
      console.log("  block len:", r.text.length, "head:", JSON.stringify(r.text.slice(0, 60)));
    }
    const theBlock = reasoning.find((r) => r.text.startsWith("The"));
    // eslint-disable-next-line no-console
    console.log("assistant blocks:", run!.items.filter((i) => i.kind === "assistant").map((i) => (i as { text: string }).text.slice(0, 40)));
    expect(theBlock).toBeDefined();
    expect(theBlock!.text.length).toBeGreaterThan(1000);
  });
});
