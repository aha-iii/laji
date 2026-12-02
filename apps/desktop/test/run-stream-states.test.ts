import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import type { RunMeta, RunView } from "@laji/client-core/shared/model";
import { createRunView, reduceConversation } from "@laji/client-core/shared/reducer";
import { buildContinueStreamBlocks, continuePauseCheckpoints } from "@laji/client-core/shared/run-continue";

import { buildStreamLines } from "../../packages/laji-ui/src/activity-stream-lines";
import { RunErrorCard, StreamErrorActionsContext } from "../../packages/laji-ui/src/components/RunErrorCard";
import { PauseHarnessTail } from "../../packages/laji-ui/src/components/PauseHarnessTail";
import { WebviewI18nProvider } from "../../packages/laji-ui/src/i18n";
import { formatRunError } from "../../packages/laji-ui/src/run-error-format";

/**
 * 三态（重连 / 暂停 / 错误）在时间线里的呈现。这里跑的是界面真正调用的那几条函数：
 * `buildStreamLines` 决定时间线出不出那一行，`RunErrorCard` 决定它是红卡还是灰行。
 */

const META: RunMeta = {
  runId: "run-1",
  prompt: "do it",
  parentRunId: null,
  mode: "ask",
  modelId: "",
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 1000,
  replay: false,
};

function baseRun(partial: Partial<RunView> = {}): RunView {
  return { ...createRunView(META, "executing"), ...partial };
}

const t = (key: string) => key;
const tn = (key: string) => key;

function linesFor(items: RunView["items"], options?: { suppressDaemonRestartRow?: boolean }) {
  return buildStreamLines(items, 0, null, t, tn, options);
}

function errorItem(id: string, code: string, message: string) {
  return { kind: "error" as const, id, code, message };
}

function renderCard(
  code: string,
  message: string,
  options: { muted: boolean; onOpenSettings?: () => void; fromContext?: boolean },
) {
  const view = formatRunError(code, message);
  const card = createElement(RunErrorCard, {
    view,
    rawCode: code,
    muted: options.muted,
    onOpenSettings: options.fromContext ? undefined : options.onOpenSettings,
  });
  const tree = options.fromContext
    ? createElement(
        StreamErrorActionsContext.Provider,
        { value: { onOpenSettings: options.onOpenSettings } },
        card,
      )
    : card;
  return renderToStaticMarkup(createElement(WebviewI18nProvider, { locale: "zh-CN" }, tree));
}

describe("时间线 · 错误行", () => {
  it("缺 API key 这类能落到设置上的错，才是红卡", () => {
    const view = formatRunError("unknown", "No API key configured for this model");
    expect(view.action).toBe("settings");

    const lines = linesFor([errorItem("e1", "unknown", "No API key configured for this model")]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "error", key: "e1" });

    const html = renderCard("unknown", "No API key configured for this model", { muted: false, onOpenSettings: () => {} });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("activity-stream-error--muted");
    expect(html).toContain("<button");
  });

  it("RST 这类连接层事实降为灰行，不再是告警色", () => {
    const message = "RST_STREAM code 0 (Call ended without gRPC status)";
    expect(formatRunError("unknown", message).action).toBeUndefined();

    const lines = linesFor([errorItem("e1", "unknown", message)]);
    expect(lines).toHaveLength(1);

    const html = renderCard("unknown", message, { muted: true, onOpenSettings: () => {} });
    expect(html).toContain("activity-stream-error--muted");
    expect(html).toContain('role="note"');
    expect(html).not.toContain("<button");
  });

  it("daemon 重启判死的那条留一行灰记录（暂停行之外仍有提示），同轮只留一条", () => {
    const items = [
      errorItem("e1", "daemon_restarted", "daemon exited while this run was in progress"),
      errorItem("e2", "unknown", "daemon exited while this run was in progress"),
    ];
    const lines = linesFor(items);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "error", key: "e1" });
  });

  it("原因已经写在暂停行上时，不再多出一行同样的灰记录", () => {
    const items = [errorItem("e1", "daemon_restarted", "daemon exited while this run was in progress")];
    expect(linesFor(items, { suppressDaemonRestartRow: true })).toHaveLength(0);
  });

  it("认不出类型的错仍留一行，但只作记录", () => {
    const lines = linesFor([errorItem("e1", "internal", "boom")]);
    expect(lines).toHaveLength(1);
    const html = renderCard("internal", "boom", { muted: true });
    expect(html).toContain("activity-stream-error--muted");
    expect(html).not.toContain("<button");
  });

  it("红卡的「去设置」能从时间线的 context 拿到回调（不必逐层透传）", () => {
    const html = renderCard("unknown", "No API key configured", {
      muted: false,
      onOpenSettings: () => {},
      fromContext: true,
    });
    expect(html).toContain("<button");
    expect(html).toContain('role="alert"');
  });
});

describe("时间线 · 暂停行", () => {
  it("预算暂停的轮次产出一条 active 暂停行", () => {
    const run = baseRun({
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
    });
    const checkpoints = continuePauseCheckpoints("run-1", [run]);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ reason: "budget", resumeRunId: "run-1", active: true, continued: false });
  });

  it("中断原因就写在 Pause 行3里，且不会落进下面的追加指示框", () => {
    const html = renderToStaticMarkup(
      createElement(
        WebviewI18nProvider,
        { locale: "zh-CN" },
        createElement(PauseHarnessTail, {
          reason: "stream_interrupted",
          reasonDetail: "引擎重启，这一轮被打断",
        }),
      ),
    );
    expect(html).toContain("harness-stream-meta");
    expect(html.split("引擎重启，这一轮被打断")).toHaveLength(2);
  });

  it("被 daemon 重启判死的轮次产出 stream_interrupted 暂停行，而不是一张红卡", () => {
    const run = baseRun({
      status: "failed",
      error: { code: "daemon_restarted", message: "daemon exited while this run was in progress" },
    });
    const checkpoints = continuePauseCheckpoints("run-1", [run]);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ reason: "stream_interrupted", active: true });
  });

  it("暂停行按位置插进时间线，块顺序是 流 → 暂停", () => {
    const run = baseRun({
      status: "completed",
      items: [
        { kind: "assistant", id: "a1", text: "先看一下仓库结构" },
        { kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" },
      ],
    });
    const blocks = buildContinueStreamBlocks("run-1", run.items, [run]);
    expect(blocks.map((b) => b.kind)).toEqual(["stream", "pause"]);
    const pause = blocks[1];
    expect(pause?.kind === "pause" && pause.checkpoint.reason).toBe("budget");
  });

  it("daemon 重启的那一轮同样插出一条暂停块", () => {
    const run = baseRun({
      status: "failed",
      error: { code: "daemon_restarted", message: "daemon exited while this run was in progress" },
      items: [{ kind: "assistant", id: "a1", text: "读文件" }],
    });
    const blocks = buildContinueStreamBlocks("run-1", run.items, [run]);
    expect(blocks.map((b) => b.kind)).toEqual(["stream", "pause"]);
  });
});

describe("时间线 · 重连", () => {
  it("重连状态挂在 run 上（内存），run 到终态就不再接受", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META });
    state = reduceConversation(state, { type: "streamState", runId: "run-1", state: "reconnecting", attempt: 2, max: 5 });
    expect(state.runs[0]).toMatchObject({ streamState: "reconnecting", streamAttempt: 2, streamAttemptMax: 5 });

    // 重连结束（state=null）就把这三个字段清掉，界面上不会留下「正在重连」。
    state = reduceConversation(state, { type: "streamState", runId: "run-1", state: null });
    expect(state.runs[0]?.streamState).toBeNull();
    expect(state.runs[0]?.streamAttempt).toBeNull();
  });

  it("重连不写进 items，所以它不是一条会留在时间线上的记录", () => {
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: META });
    state = reduceConversation(state, { type: "streamState", runId: "run-1", state: "reconnecting", attempt: 1, max: 5 });
    expect(state.runs[0]?.items).toHaveLength(0);
    expect(linesFor(state.runs[0]!.items)).toHaveLength(0);
  });

  it("流断了留下的 error 事件成为时间线上的那一行", () => {
    const run = baseRun({
      items: [errorItem("e1", "unknown", "RST_STREAM code 0 (Call ended without gRPC status)")],
    });
    const lines = linesFor(run.items);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.kind === "error" && lines[0].item.id).toBe("e1");
  });
});
