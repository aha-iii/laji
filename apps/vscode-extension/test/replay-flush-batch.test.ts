import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/shared/events";
import { batchHeldEvents } from "../src/panel/replay-post-hold";

function ev(seq: number): RunEvent {
  return { kind: "status", seq, status: "running", timestampMs: seq } as unknown as RunEvent;
}

describe("batchHeldEvents（与桌面 runEventBatch 同形）", () => {
  it("空输入不产出帧", () => {
    expect(batchHeldEvents([])).toEqual([]);
  });

  it("同轮的行合成一帧且保持原序", () => {
    const frames = batchHeldEvents([
      { runId: "r1", event: ev(1) },
      { runId: "r1", event: ev(2) },
      { runId: "r1", event: ev(3) },
    ]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.runId).toBe("r1");
    expect(frames[0]?.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("跨轮按首次出现顺序输出，轮内序不变", () => {
    const frames = batchHeldEvents([
      { runId: "r1", event: ev(1) },
      { runId: "r2", event: ev(10) },
      { runId: "r1", event: ev(2) },
      { runId: "r2", event: ev(11) },
    ]);
    expect(frames.map((f) => f.runId)).toEqual(["r1", "r2"]);
    expect(frames[0]?.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(frames[1]?.events.map((e) => e.seq)).toEqual([10, 11]);
  });
});
