import { describe, expect, it } from "vitest";

import { appReducer, initialState, resolveOverlayRun } from "../../../packages/laji-ui/src/state";

/**
 * 子代理弹层（`openSubagentRun` overlay）的投影收敛守护测试。
 *
 * 弹层与主时间线走的是**两条通道**：主时间线吃 `runEvent` 单条增量（`reduceConversation` 逐帧
 * 应用，天然流式），弹层吃 `subagentDetail` 的**整份 conversation 快照**，由 `mergeSubagentDetail`
 * 合并。快照合并不小心就会变成「上一帧覆盖新帧」，界面表现为弹层永久静态、只有关掉重开才刷新。
 * 这里把每一类帧的期望结果钉住。
 */

function reasoning(id: string, text: string) {
  return { kind: "reasoning", id, text, startedAtMs: 1 };
}

function overlayConv(items: unknown[], lastSeq: number, status = "executing") {
  return {
    runs: [
      {
        runId: "R1",
        parentRunId: "P0",
        prompt: "task",
        mode: "auto",
        modelId: "m",
        explicitPaths: [],
        openFilesCount: 0,
        selection: null,
        createdAtMs: 1,
        replay: status === "completed",
        status,
        items,
        metrics: null,
        error: null,
        lastSeq,
        endedAtMs: status === "completed" ? 999 : null,
        streamError: null,
        contextBreakdown: null,
        queryRefined: null,
        lastCompaction: null,
        todos: [],
        changes: null,
      },
    ],
  };
}

function push(state: ReturnType<typeof appReducer>, conversation: unknown) {
  return appReducer(state, {
    type: "host",
    msg: { type: "subagentDetail", open: true, runId: "R1", conversation, error: null },
  } as never);
}

function reasoningEvent(seq: number, text: string) {
  return { kind: "reasoning", seq, timestampMs: seq, text };
}

function pushEvents(
  state: ReturnType<typeof appReducer>,
  events: unknown[],
  runId = "R1",
) {
  return appReducer(state, {
    type: "host",
    msg: { type: "subagentDetailEvents", runId, events },
  } as never);
}

describe("subagent overlay snapshot projection", () => {
  it("streams: every live snapshot replaces the previous frame", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1")], 10));
    expect(resolveOverlayRun(state.subagentDetail)!.items).toHaveLength(1);

    state = push(state, overlayConv([reasoning("a", "t1"), reasoning("b", "t2")], 20));
    expect(resolveOverlayRun(state.subagentDetail)!.items).toHaveLength(2);

    state = push(
      state,
      overlayConv([reasoning("a", "t1"), reasoning("b", "t2"), reasoning("c", "t3")], 30),
    );
    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(3);
    expect(run.lastSeq).toBe(30);
  });

  it("keeps the terminal frame's content and pins the terminal status", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1"), reasoning("b", "t2")], 20));

    state = push(
      state,
      overlayConv([reasoning("a", "t1"), reasoning("b", "t2"), reasoning("c", "t3")], 30, "completed"),
    );

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(3);
    expect(run.status).toBe("completed");
    expect(run.endedAtMs).toBe(999);
  });

  it("treats an empty incoming snapshot as a hole, not as new content", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1")], 10));
    state = push(state, { runs: [] });

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(1);
    expect(run.lastSeq).toBe(10);
  });

  it("never regresses a live overlay to a poorer snapshot", () => {
    let state = push(
      initialState,
      overlayConv([reasoning("a", "1"), reasoning("b", "2"), reasoning("c", "3")], 30),
    );
    state = push(state, overlayConv([reasoning("a", "1")], 10));

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(3);
    expect(run.lastSeq).toBe(30);
  });
});

/**
 * 增量帧（`subagentDetailEvents`）：弹层的进度不再靠整份快照，而是和主时间线一样吃事件。
 * 这里钉住的是「不丢内容、也不重复内容」：流式正文不能因重投而加倍，丢批不能永久冻住弹层。
 */
describe("subagent overlay incremental frames", () => {
  it("appends events to the open child run", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1")], 10));
    state = pushEvents(state, [reasoningEvent(11, "t2"), reasoningEvent(12, "t3")]);

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(1);
    expect(run.items[0]).toMatchObject({ kind: "reasoning", text: "t1t2t3" });
    expect(run.lastSeq).toBe(12);
  });

  it("ignores frames for a run that is not the open one", () => {
    const state = pushEvents(
      push(initialState, overlayConv([reasoning("a", "t1")], 10)),
      [reasoningEvent(11, "x")],
      "R2",
    );

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(1);
    expect(run.items[0]).toMatchObject({ text: "t1" });
  });

  it("drops replayed events so a resubscribe cannot double the streamed text", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1")], 10));
    const batch = [reasoningEvent(11, "t2"), reasoningEvent(12, "t3")];
    state = pushEvents(state, batch);
    // 宿主续订时从已应用水位重放，同一批会再来一遍。
    state = pushEvents(state, batch);

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.items).toHaveLength(1);
    expect(run.items[0]).toMatchObject({ text: "t1t2t3" });
    expect(run.lastSeq).toBe(12);
  });

  it("waits for the keyframe when the child run is not on the overlay yet", () => {
    const state = pushEvents(initialState, [reasoningEvent(11, "x")]);

    expect(state.subagentDetail.open).toBe(false);
    expect(state.subagentDetail.conversation.runs).toHaveLength(0);
  });

  it("converges when a later keyframe lands on top of incremental frames", () => {
    let state = push(initialState, overlayConv([reasoning("a", "t1")], 10));
    state = pushEvents(state, [reasoningEvent(11, "t2")]);
    state = push(state, overlayConv([reasoning("a", "t1t2"), reasoning("b", "t3")], 12, "completed"));

    const run = resolveOverlayRun(state.subagentDetail)!;
    expect(run.status).toBe("completed");
    expect(run.items).toHaveLength(2);
    expect(run.lastSeq).toBe(12);
  });
});
