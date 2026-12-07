// 「时间线突然消失」的回归护栏。
//
// 现场（main.log）：发完一条消息后，主进程会再推一帧 conversation 为空、但
// `sessionView.sessionRootRunId` 指向**当前这条会话**的 `loading` 帧（切工作区恢复、init
// 重新点名等路径都会这么发）。渲染端以前只按「行有没有重叠」判断是不是同一会话 ——
// 空帧必然没有重叠，于是整块时间线被清掉；恢复一旦慢、被后一次激活抢占或失败，
// 屏幕上就再也没东西把它顶回来，用户看到的就是「会话被吞掉、还停在上个会话最下面」。
//
// 判据改成「身份优先」：帧里点名了当前会话的根 run，就是同一会话。

import { describe, expect, it } from "vitest";

import { appReducer, initialState } from "../../../packages/laji-ui/src/state";
import type { AppState } from "../../../packages/laji-ui/src/state";
import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import type { HostToWebview } from "@laji/client-core/shared/messages";

function run(runId: string, items: number): RunView {
  return {
    runId,
    parentRunId: null,
    status: "completed",
    prompt: `prompt ${runId}`,
    items: Array.from({ length: items }, (_, i) => ({
      kind: "event" as const,
      id: `${runId}-e${i}`,
      payloadName: "generic",
      detailJson: "{}",
      timestampMs: 1000 + i,
    })),
    lastSeq: items,
    createdAtMs: 1000,
    endedAtMs: 2000,
  } as unknown as RunView;
}

function conversationOf(...runs: RunView[]): ConversationState {
  return { runs };
}

function view(sessionRootRunId: string | null, runIds: string[]): HostToWebview {
  return {
    type: "snapshot",
    conversation: conversationOf(),
    parentRunId: null,
    sessionView: {
      phase: sessionRootRunId === null ? "draft" : "loading",
      sessionRootRunId,
      draftId: sessionRootRunId === null ? "sidebar-draft:2" : null,
      title: null,
      runIds,
      error: null,
      origin: "live",
    },
  } as unknown as HostToWebview;
}

function withTimeline(): AppState {
  return {
    ...initialState,
    conversation: conversationOf(run("run-1", 3)),
  };
}

function apply(state: AppState, msg: HostToWebview): AppState {
  return appReducer(state, { type: "host", msg });
}

describe("adopting a host session frame", () => {
  it("keeps the rendered timeline when the frame names the same session without rows", () => {
    const next = apply(withTimeline(), view("run-1", []));

    expect(next.conversation.runs).toHaveLength(1);
    expect(next.conversation.runs[0]?.items).toHaveLength(3);
  });

  it("clears the pane for a blank draft frame (new task)", () => {
    const next = apply(withTimeline(), view(null, []));

    expect(next.conversation.runs).toHaveLength(0);
  });

  it("replaces the pane when the frame names a different session", () => {
    const next = apply(withTimeline(), view("run-9", []));

    expect(next.conversation.runs).toHaveLength(0);
  });

  it("keeps a skeleton frame's structure but drops rows it does not carry", () => {
    const state = withTimeline();
    const next = apply(state, {
      type: "snapshot",
      conversation: conversationOf(run("run-1", 0), run("run-2", 0)),
      parentRunId: "run-1",
      sessionView: {
        phase: "ready",
        sessionRootRunId: "run-1",
        draftId: null,
        title: null,
        runIds: ["run-1", "run-2"],
        error: null,
        origin: "daemon",
      },
    } as unknown as HostToWebview);

    expect(next.conversation.runs.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(next.conversation.runs[0]?.items).toHaveLength(3);
    expect(next.parentRunId).toBe("run-1");
  });
});
