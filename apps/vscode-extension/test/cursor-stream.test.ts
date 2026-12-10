import { describe, expect, it } from "vitest";

import type { StreamLineData } from "../../../packages/laji-ui/src/activity-stream-group";
import type { RunItem } from "../src/shared/model";
import { coalesceThoughtPhases, countThoughtUnits, finalizeThoughtDurations } from "../../../packages/laji-ui/src/cursor-stream";

describe("countThoughtUnits", () => {
  it("counts latin words and cjk characters", () => {
    expect(countThoughtUnits("hello world")).toBe(2);
    expect(countThoughtUnits("定位 bug")).toBe(3);
    expect(countThoughtUnits("")).toBe(0);
  });
});

describe("coalesceThoughtPhases", () => {
  it("merges reasoning with following interim but keeps separate reasoning phases", () => {
    const raw: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 5, text: "step one", live: false },
      { key: "a1", kind: "interim", words: 8, text: "step two", live: false },
      { key: "r2", kind: "reasoning", words: 3, text: "after tool", live: false },
    ];
    const merged = coalesceThoughtPhases(raw);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      kind: "reasoning",
      key: "r1",
      text: "step one\n\nstep two",
    });
    expect(merged[1]).toMatchObject({
      kind: "reasoning",
      key: "r2",
      text: "after tool",
    });
  });

  it("drops interim assistant prose when mergeInterim is false", () => {
    const raw: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 2, text: "real think", live: false },
      { key: "a1", kind: "interim", words: 20, text: "Planning read operations and retrying tools…", live: false },
    ];
    expect(coalesceThoughtPhases(raw, { mergeInterim: false })).toMatchObject([
      { kind: "reasoning", text: "real think" },
    ]);
  });

  it("splits thought phases on tool lines", () => {
    const toolLine: StreamLineData = {
      key: "t1",
      kind: "tool-plain",
      label: "Read",
      detail: "foo.ts",
      path: "/foo.ts",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "read",
        argumentsJson: "{}",
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    const raw: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 2, text: "before", live: false },
      toolLine,
      { key: "r2", kind: "reasoning", words: 2, text: "after", live: true },
    ];
    const merged = coalesceThoughtPhases(raw);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ kind: "reasoning", text: "before" });
    expect(merged[1]).toBe(toolLine);
    expect(merged[2]).toMatchObject({ kind: "reasoning", text: "after", live: true });
  });
});

describe("finalizeThoughtDurations", () => {
  it("skips misleading wall-clock duration when no tool ran after the thought", () => {
    const lines: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 3, text: "hmm", live: false, startedAtMs: 0 },
    ];
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "hmm", startedAtMs: 0 },
      { kind: "assistant", id: "a1", text: "done" },
    ];
    const out = finalizeThoughtDurations(lines, items, 982_000);
    expect(out[0]?.kind).toBe("reasoning");
    if (out[0]?.kind === "reasoning") {
      expect(out[0].durationMs).toBeUndefined();
    }
  });
});

describe("coalesceThoughtPhases live tail", () => {
  it("does not mark a settled tail thought live when an earlier raw line was live", () => {
    const toolLine: StreamLineData = {
      key: "t1",
      kind: "tool-plain",
      label: "Read",
      detail: "foo.ts",
      path: "/foo.ts",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "read",
        argumentsJson: "{}",
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    const raw: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 80, text: "before delegate", live: true },
      toolLine,
      { key: "r2", kind: "reasoning", words: 12, text: "after delegate", live: false },
    ];
    const merged = coalesceThoughtPhases(raw);
    expect(merged[2]).toMatchObject({ kind: "reasoning", text: "after delegate", live: false });
  });
});
