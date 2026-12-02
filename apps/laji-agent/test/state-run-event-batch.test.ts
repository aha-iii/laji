import { describe, expect, it } from "vitest";

import { appReducer, initialState } from "@laji/ui/state";
import type { RunMeta } from "@laji/client-core/shared/model";
import type { RunEvent } from "@laji/client-core/shared/events";

const RUN_ID = "run-1";

function seedRun(): ReturnType<typeof appReducer> {
  const run: RunMeta = {
    runId: RUN_ID,
    prompt: "test",
    parentRunId: null,
    mode: null,
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
  };
  return appReducer(initialState, { type: "host", msg: { type: "runCreated", run, status: 2 } } as never);
}

function assistantTexts(state: ReturnType<typeof appReducer>): string[] {
  const run = state.conversation.runs.find((r) => r.runId === RUN_ID);
  return ((run?.items ?? []) as Array<{ kind: string; text?: string }>)
    .filter((i) => i.kind === "assistant")
    .map((i) => i.text ?? "");
}

function reasoningTexts(state: ReturnType<typeof appReducer>): string[] {
  const run = state.conversation.runs.find((r) => r.runId === RUN_ID);
  return ((run?.items ?? []) as Array<{ kind: string; text?: string }>)
    .filter((i) => i.kind === "reasoning")
    .map((i) => i.text ?? "");
}

function delta(seq: number, text: string): RunEvent {
  return { kind: "delta", seq, timestampMs: seq, text } as RunEvent;
}
function reasoning(seq: number, text: string): RunEvent {
  return { kind: "reasoning", seq, timestampMs: seq, text } as RunEvent;
}
function toolStarted(seq: number, callId: string): RunEvent {
  return {
    kind: "toolStarted",
    seq,
    timestampMs: seq,
    callId,
    toolName: "builtin:read_file",
    argumentsJson: "{}",
    preview: "",
  } as unknown as RunEvent;
}

function runLastSeq(state: ReturnType<typeof appReducer>): number {
  return state.conversation.runs.find((r) => r.runId === RUN_ID)?.lastSeq ?? 0;
}

function batch(state: ReturnType<typeof appReducer>, events: RunEvent[]): ReturnType<typeof appReducer> {
  return appReducer(state, { type: "host", msg: { type: "runEventBatch", runId: RUN_ID, events } });
}

function oneByOne(state: ReturnType<typeof appReducer>, events: RunEvent[]): ReturnType<typeof appReducer> {
  return events.reduce(
    (acc, event) => appReducer(acc, { type: "host", msg: { type: "runEvent", runId: RUN_ID, event } }),
    state,
  );
}

/**
 * 现场症状：子代理卡片正文「逐块交错加倍」（第第 3939––6767 行行原文原文如下：），
 * 只在实时流上出现，重开会话（走 snapshot）正常 —— 落盘的增量本身没有重复，
 * 重复发生在渲染器把批量帧折进投影的这一步：合并后的帧只带批首的 seq，
 * 于是 `seq <= lastSeq` 这道唯一幂等闸门再也拦不住同批内被重投的块。
 */
const CHUNKS: RunEvent[] = [
  delta(1, "第"),
  delta(2, " 39"),
  delta(3, "–"),
  delta(4, "67"),
  delta(5, " 行"),
  delta(6, "原文"),
  delta(7, "如下："),
];

/** 同一批里每块文本各投递两次。 */
function withRedelivery(events: RunEvent[]): RunEvent[] {
  return events.flatMap((event) => [event, { ...event }]);
}

const STREAMED = "第 39–67 行原文如下：";

describe("appReducer runEventBatch delta coalescing", () => {
  it("merges consecutive delta events into a single assistant item", () => {
    const next = appReducer(seedRun(), {
      type: "host",
      msg: {
        type: "runEventBatch",
      runId: RUN_ID,
      events: [delta(1, "Hello"), delta(2, " "), delta(3, "world")],
      },
    });
    expect(assistantTexts(next)).toEqual(["Hello world"]);
  });

  it("keeps reasoning and answer deltas as separate blocks", () => {
    const next = appReducer(seedRun(), {
      type: "host",
      msg: {
        type: "runEventBatch",
      runId: RUN_ID,
      events: [reasoning(1, "think"), reasoning(2, "ing"), delta(3, "answer")],
      },
    });
    expect(reasoningTexts(next)).toEqual(["thinking"]);
    expect(assistantTexts(next)).toEqual(["answer"]);
  });

  it("starts a new assistant item after a tool event interrupts the stream", () => {
    const next = appReducer(seedRun(), {
      type: "host",
      msg: {
        type: "runEventBatch",
      runId: RUN_ID,
      events: [delta(1, "part one "), toolStarted(2, "c1"), delta(3, "part two")],
      },
    });
    expect(assistantTexts(next)).toEqual(["part one ", "part two"]);
  });

  it("preserves empty-text deltas without creating phantom items", () => {
    const next = appReducer(seedRun(), {
      type: "host",
      msg: {
        type: "runEventBatch",
      runId: RUN_ID,
      events: [delta(1, ""), delta(2, "real"), delta(3, "")],
      },
    });
    expect(assistantTexts(next)).toEqual(["real"]);
  });
});

describe("appReducer runEventBatch 重投与水位", () => {
  it("批内重投的块不会被拼进正文", () => {
    expect(assistantTexts(batch(seedRun(), withRedelivery(CHUNKS)))).toEqual([STREAMED]);
  });

  it("与逐条 runEvent 的结果一致", () => {
    const batched = batch(seedRun(), withRedelivery(CHUNKS));
    expect(assistantTexts(batched)).toEqual(assistantTexts(oneByOne(seedRun(), CHUNKS)));
    expect(runLastSeq(batched)).toBe(runLastSeq(oneByOne(seedRun(), CHUNKS)));
  });

  it("水位推进到批内最大 seq，而不是批首", () => {
    expect(runLastSeq(batch(seedRun(), CHUNKS))).toBe(7);
  });

  it("整批重投被幂等丢弃", () => {
    const once = batch(seedRun(), CHUNKS);
    const twice = batch(once, withRedelivery(CHUNKS));
    expect(assistantTexts(twice)).toEqual(assistantTexts(once));
    expect(runLastSeq(twice)).toBe(runLastSeq(once));
  });

  it("断点续传：批首重放已应用的前缀时只追加新内容", () => {
    const once = batch(seedRun(), CHUNKS);
    const resumed = batch(once, [...withRedelivery(CHUNKS), delta(8, "\n\n```tsx")]);
    expect(assistantTexts(resumed)).toEqual([`${STREAMED}\n\n\`\`\`tsx`]);
    expect(runLastSeq(resumed)).toBe(8);
  });
});
