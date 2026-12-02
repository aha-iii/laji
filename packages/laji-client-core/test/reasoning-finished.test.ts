import { describe, expect, it } from "vitest";

import { normalizeRunEvent } from "../src/shared/events";
import type { RunMeta, RunItem } from "../src/shared/model";
import { applyRunEvent, createRunView } from "../src/shared/reducer";

/**
 * `ReasoningFinished` — the daemon-side close of a turn's reasoning segment.
 *
 * `AssistantDelta(kind=REASONING)` is an open interval: nothing marks where it ends, so the
 * stream could not tell 「模型还在想」 from 「模型想完了、正在拼工具参数」. That gap is what left
 * the activity stream stuck on 「Think · 思考中」 for the seconds a model spends streaming
 * tool-call arguments. The event is consumed as an inert tail item — these tests pin down
 * both the wire mapping and the "tail moves, no row is produced" contract.
 */

const META: RunMeta = {
  runId: "run-1",
  prompt: "q",
  parentRunId: null,
  mode: null,
  modelId: null,
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 0,
  replay: false,
};

function kinds(items: RunItem[]): string[] {
  return items.map((i) => i.kind);
}

describe("normalizeRunEvent reasoning_finished", () => {
  it("maps the payload to a reasoningFinished event", () => {
    const ev = normalizeRunEvent({
      run_id: "r",
      event_seq: "7",
      timestamp_ms: "1700000000000",
      payload: "reasoning_finished",
      reasoning_finished: { reason: "tool_call", reasoning_bytes: 412 },
    });
    expect(ev?.kind).toBe("reasoningFinished");
    if (ev?.kind === "reasoningFinished") {
      expect(ev.reason).toBe("tool_call");
      expect(ev.reasoningBytes).toBe(412);
      expect(ev.timestampMs).toBe(1700000000000);
    }
  });

  it("is discoverable without the proto-loader `payload` tag (member probing)", () => {
    const ev = normalizeRunEvent({
      run_id: "r",
      event_seq: "8",
      timestamp_ms: "1",
      reasoning_finished: { reason: "stream_end" },
    });
    expect(ev?.kind).toBe("reasoningFinished");
  });
});

describe("reducer reasoningFinished", () => {
  it("appends an inert marker after the reasoning row", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, { seq: 1, timestampMs: 10, kind: "reasoning", text: "Let me write" });
    run = applyRunEvent(run, {
      seq: 2,
      timestampMs: 20,
      kind: "reasoningFinished",
      reason: "tool_call",
      reasoningBytes: 13,
    });

    expect(kinds(run.items)).toEqual(["reasoning", "reasoningFinished"]);
    const tail = run.items[1];
    if (tail?.kind !== "reasoningFinished") throw new Error("expected the marker at the tail");
    expect(tail.endedAtMs).toBe(20);
    expect(tail.reason).toBe("tool_call");
  });

  it("still moves the tail when prose came between reasoning and the tool call", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, { seq: 1, timestampMs: 10, kind: "reasoning", text: "think" });
    run = applyRunEvent(run, { seq: 2, timestampMs: 11, kind: "delta", text: "现在改文件" });
    run = applyRunEvent(run, {
      seq: 3,
      timestampMs: 12,
      kind: "reasoningFinished",
      reason: "tool_call",
      reasoningBytes: 5,
    });
    // The tail must leave the assistant Note row too, otherwise `deriveLiveRunActionFromItems`
    // returns null (assistant-with-text) and no 「规划下一步」 tail shows up at all.
    expect(kinds(run.items)).toEqual(["reasoning", "assistant", "reasoningFinished"]);
  });

  it("is idempotent — a replayed marker does not stack", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, { seq: 1, timestampMs: 10, kind: "reasoning", text: "think" });
    const marker = {
      seq: 2,
      timestampMs: 20,
      kind: "reasoningFinished" as const,
      reason: "tool_call",
      reasoningBytes: 5,
    };
    run = applyRunEvent(run, marker);
    run = applyRunEvent(run, { ...marker, seq: 3 });
    expect(kinds(run.items)).toEqual(["reasoning", "reasoningFinished"]);
  });

  it("starts a fresh reasoning row after the marker (second turn)", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, { seq: 1, timestampMs: 10, kind: "reasoning", text: "first" });
    run = applyRunEvent(run, {
      seq: 2,
      timestampMs: 20,
      kind: "reasoningFinished",
      reason: "tool_call",
      reasoningBytes: 5,
    });
    run = applyRunEvent(run, { seq: 3, timestampMs: 30, kind: "reasoning", text: "second" });
    expect(kinds(run.items)).toEqual(["reasoning", "reasoningFinished", "reasoning"]);
  });

  it("ignores a stale seq, like every other event", () => {
    let run = createRunView(META, "executing");
    run = applyRunEvent(run, { seq: 5, timestampMs: 10, kind: "reasoning", text: "think" });
    run = applyRunEvent(run, {
      seq: 4,
      timestampMs: 20,
      kind: "reasoningFinished",
      reason: "tool_call",
      reasoningBytes: 5,
    });
    expect(kinds(run.items)).toEqual(["reasoning"]);
  });
});
