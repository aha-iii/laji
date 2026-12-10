import { describe, expect, it } from "vitest";

import type { RunItem } from "../src/shared/model";
import {
  buildTimelineSegments,
  isProtocolPlaceholderAssistantText,
  planPrefaceAnswerId,
  shouldShowFinalAnswer,
} from "@laji/ui/timeline-segments";

function grep(id: string): RunItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName: "builtin:grep",
    argumentsJson: "{}",
    state: "ok",
    output: "",
    outputBytes: 0,
    durationMs: 10,
    startedAtMs: 0,
  };
}

function shell(id: string, state: RunItem extends { kind: "tool" } ? RunItem["state"] : never = "ok"): RunItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName: "builtin:run_terminal",
    argumentsJson: '{"command":"npm test"}',
    state,
    output: "ok",
    outputBytes: 2,
    durationMs: 100,
    startedAtMs: 50,
  };
}

describe("shouldShowFinalAnswer", () => {
  it("hides answer while reasoning continues after it", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "assistant", id: "a1", text: "draft" },
      { kind: "reasoning", id: "r1", text: "still thinking", startedAtMs: 100 },
    ];
    expect(shouldShowFinalAnswer(items, "a1", false)).toBe(false);
  });

  it("hides answer while a shell command is still running after it", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "draft" },
      shell("s1", "running"),
    ];
    expect(shouldShowFinalAnswer(items, "a1", false)).toBe(false);
  });

  it("keeps post-tool planning prose in the stream while Auto is still live", () => {
    const items: RunItem[] = [
      grep("g1"),
      grep("g2"),
      {
        kind: "assistant",
        id: "a1",
        text: "I have enough context. Let me read the remaining key sections to ground the answer.",
      },
    ];
    expect(shouldShowFinalAnswer(items, "a1", false, "auto")).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", false)).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto")).toBe(true);
  });

  it("shows the answer bubble only after the run finishes (Auto)", () => {
    const items: RunItem[] = [grep("g1"), shell("s1"), { kind: "assistant", id: "a1", text: "done" }];
    expect(shouldShowFinalAnswer(items, "a1", false, "auto")).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto")).toBe(true);
  });

  it("streams user-facing assistant prose in the answer bubble before tools run (Ask)", () => {
    const items: RunItem[] = [{ kind: "assistant", id: "a1", text: "我是 Laji，一个在…" }];
    expect(shouldShowFinalAnswer(items, "a1", false, "ask")).toBe(true);
  });

  it("keeps pre-tool assistant in the activity stream for Auto (Think), not the answer bubble", () => {
    const items: RunItem[] = [{ kind: "assistant", id: "a1", text: "**结论**\n\n- 不能编造" }];
    expect(shouldShowFinalAnswer(items, "a1", false, "auto")).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto")).toBe(true);
  });

  it("keeps tail assistant after reasoning in the stream until Auto finishes", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "reasoning", id: "r1", text: "plan reads", startedAtMs: 0 },
      { kind: "assistant", id: "a1", text: "plan reads continued" },
    ];
    expect(shouldShowFinalAnswer(items, "a1", false, "auto")).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto")).toBe(true);
    expect(shouldShowFinalAnswer(items, "a1", false, "ask")).toBe(true);
  });

  it("hides gateway empty-content protocol placeholders", () => {
    const text = "[System: Empty message content sanitised to satisfy protocol]";
    expect(isProtocolPlaceholderAssistantText(text)).toBe(true);
    expect(isProtocolPlaceholderAssistantText("[System: Empty message content sanitized to satisfy protocol]")).toBe(
      true,
    );
    expect(isProtocolPlaceholderAssistantText("案例查到了。")).toBe(false);
    const items: RunItem[] = [grep("g1"), { kind: "assistant", id: "a1", text }];
    expect(shouldShowFinalAnswer(items, "a1", false)).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true)).toBe(false);
  });

  it("always shows answer when run is terminal", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "done" },
      { kind: "reasoning", id: "r1", text: "late", startedAtMs: 1 },
    ];
    expect(shouldShowFinalAnswer(items, "a1", true)).toBe(true);
  });

  it("keeps cancelled Auto prose in Think — not a bottom answer bubble", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a1", text: "I'll create two subagents to fetch weather info." },
      {
        kind: "tool",
        id: "spawn-1",
        callId: "spawn-1",
        toolName: "builtin:spawn_subagent",
        argumentsJson: "{}",
        state: "cancelled",
        output: "cancelled",
        outputBytes: 0,
        durationMs: 10,
        startedAtMs: 1,
      },
    ];
    expect(shouldShowFinalAnswer(items, "a1", true, "auto", [], "cancelled")).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto", [], "completed")).toBe(true);
  });

  it("keeps terminal prose in Think when todos remain open (Build pause)", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "assistant", id: "a1", text: "Which route should we take?" },
    ];
    const todos = [
      { id: "plan-0", content: "step one", status: "in_progress" as const },
      { id: "plan-1", content: "step two", status: "pending" as const },
    ];
    expect(shouldShowFinalAnswer(items, "a1", true, "auto", todos)).toBe(false);
    expect(shouldShowFinalAnswer(items, "a1", true, "auto", [])).toBe(true);
  });

  it("hides answer bubble while Questions card is pending", () => {
    const items: RunItem[] = [
      {
        kind: "questions",
        id: "q1",
        callId: "c1",
        prompt: "Pick one",
        options: [],
        allowCustom: false,
        customOptionId: "other",
        decision: "pending",
        answer: null,
      },
      { kind: "assistant", id: "a1", text: "Please choose above." },
    ];
    expect(shouldShowFinalAnswer(items, "a1", true, "auto", [])).toBe(false);
  });
});

describe("buildTimelineSegments", () => {
  it("places all activity before the answer bubble when the run is terminal", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "assistant", id: "a1", text: "answer" },
      { kind: "reasoning", id: "r1", text: "tail", startedAtMs: 1 },
    ];
    expect(buildTimelineSegments(items, "a1", false)).toEqual([
      { kind: "stream", items: [items[0]!, items[1]!, items[2]!] },
    ]);
    expect(buildTimelineSegments(items, "a1", true)).toEqual([
      { kind: "stream", items: [items[0]!, items[2]!] },
      { kind: "answer", item: items[1]! as Extract<RunItem, { kind: "assistant" }> },
    ]);
  });

  it("keeps Think rows between Explore bursts after the run finishes", () => {
    const read = (id: string, path: string, ms: number): RunItem => ({
      kind: "tool",
      id,
      callId: id,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: ms,
    });
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先搜。", startedAtMs: 0 },
      read("t1", "a.ts", 10),
      { kind: "assistant", id: "a-mid", text: "还要再读几段。" },
      read("t2", "b.ts", 20),
      { kind: "assistant", id: "a-final", text: "结论正文" },
    ];
    const segs = buildTimelineSegments(items, "a-final", true);
    expect(segs.map((s) => s.kind)).toEqual(["stream", "answer"]);
    expect(segs[0]?.kind === "stream" && segs[0].items.map((i) => i.id)).toEqual([
      "r1",
      "t1",
      "a-mid",
      "t2",
    ]);
  });

  it("keeps tools that follow the final answer in the stream", () => {
    const read = (id: string, path: string, ms: number): RunItem => ({
      kind: "tool",
      id,
      callId: id,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: ms,
    });
    const items: RunItem[] = [
      read("r1", "a.ts", 10),
      { kind: "assistant", id: "a1", text: "结论" },
      read("r2", "b.ts", 20),
      read("r3", "c.ts", 30),
    ];
    const segs = buildTimelineSegments(items, "a1", true);
    expect(segs).toHaveLength(2);
    expect(segs[0]?.kind).toBe("stream");
    if (segs[0]?.kind !== "stream") throw new Error("expected stream");
    expect(segs[0].items.map((i) => i.id)).toEqual(["r1", "r2", "r3"]);
    expect(segs[1]?.kind).toBe("answer");
  });

  it("keeps subagent delegate rows in the pre-answer stream", () => {
    const spawn: RunItem = {
      kind: "tool",
      id: "spawn",
      callId: "spawn",
      toolName: "builtin:spawn_subagent",
      argumentsJson: '{"task":"audit"}',
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: 50,
    };
    const sub: RunItem = {
      kind: "subagent",
      id: "sub",
      childRunId: "child",
      task: "audit",
      subagentKind: "explore",
      status: "completed",
      summaryLen: 12,
    };
    const items: RunItem[] = [
      grep("g1"),
      spawn,
      sub,
      { kind: "assistant", id: "a1", text: "结论" },
      grep("g2"),
    ];
    const segs = buildTimelineSegments(items, "a1", true);
    expect(segs[0]?.kind).toBe("stream");
    if (segs[0]?.kind !== "stream") throw new Error("expected stream");
    expect(segs[0].items.some((i) => i.kind === "subagent")).toBe(true);
    expect(segs[0].items.some((i) => i.kind === "tool" && i.toolName === "builtin:spawn_subagent")).toBe(true);
    expect(segs[1]?.kind).toBe("answer");
  });

  it("does not promote the assistant before a plan card to an Answer segment", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "assistant", id: "a-preface", text: "clarification answer" },
      {
        kind: "plan",
        id: "plan-1",
        callId: "plan",
        planMarkdown: "## Plan\n1. step",
        decision: "approved",
        continuationRunId: null,
      },
      { kind: "assistant", id: "a-final", text: "done" },
    ];
    expect(planPrefaceAnswerId(items)).toBeNull();
    const segs = buildTimelineSegments(items, "a-final", true);
    expect(segs.map((s) => s.kind)).toEqual(["stream", "answer"]);
    expect(segs[1]?.kind === "answer" && segs[1].item.id).toBe("a-final");
  });

  it("keeps live Auto assistant in the stream so the next Explore can follow", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "assistant", id: "a1", text: "信息还不够，继续读关键段落。" },
      grep("g2"),
    ];
    expect(shouldShowFinalAnswer(items, "a1", false, "auto")).toBe(false);
    expect(buildTimelineSegments(items, "a1", false).map((s) => s.kind)).toEqual(["stream"]);
    expect(buildTimelineSegments(items, "a1", true).map((s) => s.kind)).toEqual(["stream", "answer"]);
  });

  it("keeps the tail assistant in the stream until showFinalAnswer is set", () => {
    const items: RunItem[] = [
      grep("g1"),
      { kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 },
      { kind: "assistant", id: "a1", text: "planning…" },
    ];
    expect(buildTimelineSegments(items, "a1", false)).toEqual([
      { kind: "stream", items: [items[0]!, items[1]!, items[2]!] },
    ]);
    expect(buildTimelineSegments(items, "a1", true)).toEqual([
      { kind: "stream", items: [items[0]!, items[1]!] },
      { kind: "answer", item: items[2]! as Extract<RunItem, { kind: "assistant" }> },
    ]);
  });
});
