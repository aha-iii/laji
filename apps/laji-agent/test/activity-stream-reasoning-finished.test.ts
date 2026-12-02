import { describe, expect, it } from "vitest";

import { buildStreamLines } from "@laji/ui/activity-stream-lines";
import { finalizeThoughtDurations } from "@laji/ui/cursor-stream";
import { deriveLiveRunActionFromItems, isPlanPhaseCueSuppressed } from "@laji/ui/run-activity";

import type { RunItem } from "@laji/client-core/shared/model";

/**
 * 「推理已停、工具事件未到」空档的尾行语义。
 *
 * 症状：模型停笔思考后开始流式生成工具调用参数（可能数秒），这期间 daemon 不发任何事件，
 * 活动流只能停在「Think · 思考中」。`ReasoningFinished` 落地为一个**不可见尾标记**，靠
 * 「live 判据 = 最后一条 item」这一既有约定，把尾位从 Think 行挪开，让尾行落到「规划下一步」。
 *
 * 这个文件锁的就是那一串间接后果：它不该渲染行，但它必须改变尾项推导。
 */

const t = (key: string) => key;
const tn = (key: string, n: number) => `${key}:${n}`;

function tool(id: string, toolName: string, startedAtMs: number): RunItem {
  return {
    kind: "tool",
    id,
    callId: `call-${id}`,
    toolName,
    argumentsJson: "{}",
    state: "ok",
    output: "ok",
    outputBytes: 2,
    durationMs: 20,
    startedAtMs,
  };
}

/** reasoning → reasoningFinished → 工具行尚未到达（正是空档里的时间线）。 */
function timeline(withMarker: boolean): RunItem[] {
  const items: RunItem[] = [
    tool("tool-w1", "builtin:write_file", 1000),
    { kind: "reasoning", id: "think-2", text: "Let me write the second half", startedAtMs: 5000 },
  ];
  if (withMarker) {
    items.push({
      kind: "reasoningFinished",
      id: "reasoning-end-3",
      reason: "tool_call",
      reasoningBytes: 400,
      endedAtMs: 9000,
    });
  }
  return items;
}

describe("ReasoningFinished as the timeline tail", () => {
  it("flips the live phase from reasoning to planning", () => {
    expect(deriveLiveRunActionFromItems(timeline(false), false, t)?.phase).toBe("reasoning");
    expect(deriveLiveRunActionFromItems(timeline(true), false, t)).toEqual({
      phase: "planning",
      labelKey: "live.waitingModel",
    });
  });

  it("un-suppresses the planning tail row", () => {
    const live = (withMarker: boolean) => deriveLiveRunActionFromItems(timeline(withMarker), false, t);
    expect(isPlanPhaseCueSuppressed(timeline(false), false, live(false))).toBe(true);
    expect(isPlanPhaseCueSuppressed(timeline(true), false, live(true))).toBe(false);
  });

  it("still moves the tail when prose came between reasoning and the tool call", () => {
    const items: RunItem[] = [
      tool("tool-w1", "builtin:write_file", 1000),
      { kind: "reasoning", id: "think-2", text: "think", startedAtMs: 2000 },
      { kind: "assistant", id: "asst-3", text: "现在改文件。" },
      {
        kind: "reasoningFinished",
        id: "reasoning-end-4",
        reason: "tool_call",
        reasoningBytes: 5,
        endedAtMs: 3000,
      },
    ];
    // 尾项是 assistant-with-text 时 `deriveLiveRunActionFromItems` 直接 return null（防纯 Q&A
    // 误卡），所以只在理由段之后插标记是不够的——正文之后的标记同样必要。
    expect(deriveLiveRunActionFromItems(items, false, t)?.phase).toBe("planning");
  });

  it("renders no row of its own", () => {
    const withMarker = buildStreamLines(timeline(true), 9000, null, t, tn, {});
    const without = buildStreamLines(timeline(false), 9000, null, t, tn, {});
    expect(withMarker.map((l) => l.kind)).toEqual(without.map((l) => l.kind));
    expect(withMarker.map((l) => l.kind)).toContain("reasoning");
  });

  it("stops the Think row from being live", () => {
    const read = (withMarker: boolean) => {
      const line = buildStreamLines(timeline(withMarker), 9000, null, t, tn, {}).find(
        (l) => l.kind === "reasoning",
      );
      return line && "live" in line ? line.live : undefined;
    };
    expect(read(false)).toBe(true);
    expect(read(true)).toBe(false);
  });

  it("closes the Think duration with the marker's timestamp, before the tool row arrives", () => {
    const items = timeline(true);
    const lines = finalizeThoughtDurations(buildStreamLines(items, 9000, null, t, tn, {}), items, 9000);
    const think = lines.find((l) => l.kind === "reasoning");
    // 5000 → 9000；以前必须等 ToolCallStarted 才能算出这个数，空档里只能退化成字数标签。
    expect(think && "durationMs" in think ? think.durationMs : undefined).toBe(4000);
  });

  it("does not invent a live tail once the run is terminal", () => {
    expect(deriveLiveRunActionFromItems(timeline(true), true, t)).toBeNull();
  });
});
