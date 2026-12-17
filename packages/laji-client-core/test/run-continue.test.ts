import { describe, expect, it } from "vitest";

import { normalizeRunEvent } from "../src/shared/events";
import type { RunMeta, RunView } from "../src/shared/model";
import { EMPTY_CONVERSATION } from "../src/shared/model";
import type { RunEventProto } from "../src/shared/protocol";
import { createRunView, normalizeConversationState, reduceConversation, visibleRunsOf } from "../src/shared/reducer";
import {
  buildContinueStreamBlocks,
  continueMergedChildRuns,
  continuePauseCheckpoints,
  isBudgetPausedRun,
  isContinueMergedChildRun,
  isDaemonRestartedFailure,
  isDaemonRestartedRun,
  isRecoverableFailedRun,
  isStreamInterruptedRun,
  isSilentContinuePrompt,
  isUserStoppedRun,
  mergeContinueChainRun,
  runContinueReason,
} from "../src/shared/run-continue";

function baseRun(partial: Partial<RunView> = {}): RunView {
  return {
    ...createRunView({
      runId: "run-1",
      prompt: "p",
      parentRunId: null,
      mode: "auto",
      modelId: "m",
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 0,
      replay: false,
    }),
    ...partial,
  };
}

describe("run-continue", () => {
  it("detects budget pause", () => {
    const run = baseRun({
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
    });
    expect(isBudgetPausedRun(run)).toBe(true);
    expect(runContinueReason(run)).toBe("budget");
  });

  it("detects wall-clock budget pause", () => {
    const run = baseRun({
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b2", used: 1000, max: 1000, limitKind: "wall" }],
    });
    expect(isBudgetPausedRun(run)).toBe(true);
    expect(runContinueReason(run)).toBe("budget");
  });

  it("detects stream interruption", () => {
    const run = baseRun({ status: "failed", streamError: "connection reset" });
    expect(isStreamInterruptedRun(run)).toBe(true);
    expect(runContinueReason(run)).toBe("stream_interrupted");
  });

  it("detects a run killed by a daemon restart", () => {
    const run = baseRun({
      status: "failed",
      error: { code: "daemon_restarted", message: "daemon exited while this run was in progress" },
    });
    expect(isDaemonRestartedRun(run)).toBe(true);
    expect(runContinueReason(run)).toBe("stream_interrupted");
  });

  it("recognises a daemon restart that only left its text on streamError", () => {
    const run = baseRun({
      status: "failed",
      streamError: "daemon exited while this run was in progress",
    });
    expect(isDaemonRestartedRun(run)).toBe(true);
    expect(runContinueReason(run)).toBe("stream_interrupted");
    expect(continuePauseCheckpoints(run.runId, [run])).toHaveLength(1);
  });

  it("recognises the daemon-restart receipt wherever it lands", () => {
    expect(isDaemonRestartedFailure("daemon_restarted", "whatever")).toBe(true);
    expect(isDaemonRestartedFailure(null, "daemon exited while this run was in progress")).toBe(true);
    expect(isDaemonRestartedFailure("stream_error", "connection reset")).toBe(false);
    expect(isDaemonRestartedFailure(undefined, undefined)).toBe(false);
  });

  it("认回一个只有 failed 状态、一处原因都没留下的一轮", () => {
    // 重连回来只同步到 status=failed，daemon_restarted 那条 error 事件从没到过 renderer。
    const run = baseRun({ status: "failed" });
    expect(runContinueReason(run)).toBe("stream_interrupted");
    expect(continuePauseCheckpoints(run.runId, [run])).toHaveLength(1);
  });

  it("流里已有 error 一行的失败不算原因缺失", () => {
    const run = baseRun({
      status: "failed",
      items: [{ kind: "error", id: "e1", code: "model_error", message: "bad request" }],
    });
    expect(runContinueReason(run)).toBeNull();
    expect(continuePauseCheckpoints(run.runId, [run])).toHaveLength(0);
  });

  it("历史回放的 failed 行不凭缺失字段长暂停行", () => {
    const run = baseRun({ replay: true, status: "failed" });
    expect(runContinueReason(run)).toBeNull();
    expect(continuePauseCheckpoints(run.runId, [run])).toHaveLength(0);
  });

  it("does not treat an ordinary failure as a daemon restart", () => {
    const run = baseRun({
      status: "failed",
      error: { code: "model_error", message: "model error: bad request" },
    });
    expect(isDaemonRestartedRun(run)).toBe(false);
    expect(runContinueReason(run)).toBeNull();
  });

  it("gives a daemon-restarted run a pause row and a resume turn", () => {
    const run = baseRun({
      status: "failed",
      error: { code: "daemon_restarted", message: "daemon exited while this run was in progress" },
    });
    const checkpoints = continuePauseCheckpoints(run.runId, [run]);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ reason: "stream_interrupted", active: true, resumeRunId: run.runId });
  });

  it("does not give a plain stream interruption a pause row", () => {
    const run = baseRun({ status: "failed", streamError: "connection reset" });
    expect(continuePauseCheckpoints(run.runId, [run])).toHaveLength(0);
  });

  it("gives recoverable network/provider failures a pause row and resume action", () => {
    const cases = [
      { code: "model_error", message: "transport: error sending request for url (after 6 attempts)" },
      { code: "model_error", message: "stream_cut: connection reset by peer (stream cut; 8 attempts in 120s window)" },
      { code: "model_error", message: "http 502: bad gateway (after 6 attempts)" },
      { code: "model_error", message: "http 429: rate limit exceeded (after 6 attempts)" },
      { code: "timeout", message: "operation timed out" },
    ];
    for (const err of cases) {
      const run = baseRun({ status: "failed", error: err });
      expect(isRecoverableFailedRun(run), err.message).toBe(true);
      expect(runContinueReason(run), err.message).toBe("stream_interrupted");
      const cps = continuePauseCheckpoints(run.runId, [run]);
      expect(cps, err.message).toHaveLength(1);
      expect(cps[0]).toMatchObject({ reason: "stream_interrupted", active: true, resumeRunId: run.runId });
    }
    // 重开会话回放的断网失败同样可续跑。
    const replayed = baseRun({
      replay: true,
      status: "failed",
      error: { code: "model_error", message: "transport: dns error" },
    });
    expect(isRecoverableFailedRun(replayed)).toBe(true);
    expect(continuePauseCheckpoints(replayed.runId, [replayed])).toHaveLength(1);
    // 鉴权/配置类硬错不给续跑条。
    const authFail = baseRun({
      status: "failed",
      error: { code: "model_error", message: "http 401: invalid api key" },
    });
    expect(isRecoverableFailedRun(authFail)).toBe(false);
    expect(runContinueReason(authFail)).toBeNull();
  });

  it("treats a user stop as a final state, not a resumable pause", () => {
    const run = baseRun({
      status: "cancelled",
      items: [
        {
          kind: "tool",
          id: "t1",
          callId: "c1",
          toolName: "mcp",
          argumentsJson: "{}",
          state: "failed",
          output: "",
          outputBytes: 0,
          durationMs: 0,
          startedAtMs: 1,
        },
      ],
    });
    expect(isUserStoppedRun(run)).toBe(true);
    // 主动停止是终态：没有续跑原因，时间线上只剩一条取消行（`checkpointReasonForRun` 的 `cancelled`）。
    expect(runContinueReason(run)).toBeNull();
  });

  it("ignores replay fixtures", () => {
    const run = baseRun({ replay: true, status: "failed", streamError: "x" });
    expect(runContinueReason(run)).toBeNull();
  });

  it("recognizes silent continue prompt", () => {
    expect(isSilentContinuePrompt("continue")).toBe(true);
    expect(isSilentContinuePrompt(" Continue ")).toBe(true);
    expect(isSilentContinuePrompt("regenerate")).toBe(false);
  });

  it("merges continue follow-up runs into the anchor turn", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [
        { kind: "budgetLimit", id: "b1", used: 1, max: 1, limitKind: "tool" },
        { kind: "assistant", id: "a1", text: "part 1" },
      ],
    });
    const child = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "continue",
      status: "executing",
      items: [{ kind: "assistant", id: "a2", text: "part 2" }],
    });
    const runs = [anchor, child];
    expect(isContinueMergedChildRun(child, runs)).toBe(true);
    expect(continueMergedChildRuns("run-1", runs)).toHaveLength(1);
    const merged = mergeContinueChainRun(anchor, runs);
    expect(merged.runId).toBe("run-1");
    expect(merged.status).toBe("executing");
    expect(merged.items).toHaveLength(3);
    expect(runContinueReason(anchor, runs)).toBeNull();
    expect(runContinueReason(anchor)).toBe("budget");
  });

  it("keeps the follow-up turn's images on the pause row, not on the anchor bubble", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      explicitPaths: ["src/a.ts"],
      items: [
        { kind: "budgetLimit", id: "b1", used: 1, max: 1, limitKind: "tool" },
        { kind: "assistant", id: "a1", text: "part 1" },
      ],
    });
    const child = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "这张图里是怎么回事",
      status: "executing",
      explicitPaths: ["src/a.ts", ".laji/paste/image-373.png"],
      items: [{ kind: "assistant", id: "a2", text: "part 2" }],
    });
    const runs = [anchor, child];
    // 顶部那条用户气泡整块渲染本轮的 `explicitPaths`：续跑段的图并进来就会跑到它上面。
    expect(mergeContinueChainRun(anchor, runs).explicitPaths).toEqual(["src/a.ts"]);
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps[0]!.savedFollowUp).toBe("这张图里是怎么回事");
    expect(cps[0]!.savedAttachments).toEqual([".laji/paste/image-373.png"]);
    expect(cps[0]!.continued).toBe(true);

    // 只贴图不写字：文字是静默续跑占位符（不出现在折叠框），但图必须还在。
    const silent = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "continue",
      status: "executing",
      explicitPaths: [".laji/paste/image-374.png"],
      items: [{ kind: "assistant", id: "a2", text: "part 2" }],
    });
    const silentCp = continuePauseCheckpoints("run-1", [anchor, silent])[0]!;
    expect(silentCp.savedFollowUp).toBe("");
    expect(silentCp.savedAttachments).toEqual([".laji/paste/image-374.png"]);
  });

  it("restores the follow-up turn's image from the replayed media event", () => {
    // 与 SessionLoader 同一顺序：整条链先按 RunSummary 种成行（`explicitPaths: []`），
    // 之后 L0 事件才回放到行上。折叠框里那排只读缩略图读的就是续跑段的 `explicitPaths`，
    // 所以这一环决定了「重载会话后图还在不在」。
    const anchor: RunMeta = {
      runId: "run-1",
      prompt: "我想去黄山咋办",
      parentRunId: null,
      mode: "auto",
      modelId: "m",
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 1,
      replay: true,
    };
    const child: RunMeta = { ...anchor, runId: "run-2", parentRunId: "run-1", prompt: "22222" };
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: anchor, status: "completed" });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 1, timestampMs: 1, kind: "delta", text: "先看看" },
    });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 2, timestampMs: 1, kind: "budgetLimit", used: 1, max: 1, limitKind: "tool" },
    });
    state = reduceConversation(state, { type: "runCreated", run: child, status: "completed" });

    // `payload_json` 历史事件重放经过 gRPC 后的形状（uint32 为 number，序号和时间戳为字符串）。
    const raw: RunEventProto = {
      run_id: "run-2",
      event_seq: "4",
      timestamp_ms: "1791815164024",
      payload: "media_attached",
      media_attached: {
        path: ".laji/paste/image-14.png",
        mime_type: "image/png",
        source: "user",
        bytes: 37823,
      },
    };
    const media = normalizeRunEvent(raw);
    expect(media?.kind).toBe("mediaAttached");
    state = reduceConversation(state, { type: "runEvent", runId: "run-2", event: media! });

    const runs = normalizeConversationState(state).runs;
    expect(runs.find((r) => r.runId === "run-2")!.explicitPaths).toEqual([".laji/paste/image-14.png"]);
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps).toHaveLength(1);
    expect(cps[0]!.savedFollowUp).toBe("22222");
    expect(cps[0]!.savedAttachments).toEqual([".laji/paste/image-14.png"]);
  });

  it("still picks up the replayed media event when the cache carried a terminal lastSeq", () => {
    // 会话重开的真实顺序：磁盘缓存先把整行搬进新骨架（带着终值 `lastSeq`），daemon 随后从 0 重放
    // —— 附件事件的序号必然小于那个 `lastSeq`。以前它被 seq 闸门拦掉，带图「继续」那一轮重开后
    // 行里永远 `explicitPaths: []`，折叠框就只剩文字。
    const anchor: RunMeta = {
      runId: "run-1",
      prompt: "我想去黄山咋办",
      parentRunId: null,
      mode: "auto",
      modelId: "m",
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 1,
      replay: true,
    };
    const child: RunMeta = { ...anchor, runId: "run-2", parentRunId: "run-1", prompt: "234444" };
    let state = reduceConversation(EMPTY_CONVERSATION, { type: "runCreated", run: anchor, status: "completed" });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 1_000_200, timestampMs: 1, kind: "delta", text: "先看看" },
    });
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 1_000_201, timestampMs: 1, kind: "budgetLimit", used: 1, max: 1, limitKind: "tool" },
    });
    const anchorItems = normalizeConversationState(state).runs[0]!.items.length;
    state = reduceConversation(state, { type: "runCreated", run: child, status: "completed" });
    // 缓存搬运：新骨架行以终值 lastSeq 入场。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-2",
      event: { seq: 1_000_160, timestampMs: 1, kind: "delta", text: "…" },
    });
    // 重放同一条附件事件：序号在 lastSeq 之前。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-2",
      event: {
        seq: 3,
        timestampMs: 1,
        kind: "mediaAttached",
        path: ".laji/paste/image-17.png",
        mimeType: "image/png",
        source: "user",
        bytes: 58_299,
      },
    });
    // 累加类事件仍然按 seq 幂等：旧 delta 不会重复入列。
    state = reduceConversation(state, {
      type: "runEvent",
      runId: "run-1",
      event: { seq: 1_000_200, timestampMs: 1, kind: "delta", text: "先看看" },
    });
    const runs = normalizeConversationState(state).runs;
    expect(runs.find((r) => r.runId === "run-1")!.items).toHaveLength(anchorItems);
    expect(runs.find((r) => r.runId === "run-2")!.explicitPaths).toEqual([".laji/paste/image-17.png"]);
    expect(continuePauseCheckpoints("run-1", runs)[0]!.savedAttachments).toEqual([".laji/paste/image-17.png"]);
  });

  it("keeps a historical pause row with follow-up only in the checkpoint", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [
        { kind: "budgetLimit", id: "b1", used: 1, max: 1, limitKind: "tool" },
        { kind: "tool", id: "t1", callId: "c1", toolName: "mcp", argumentsJson: "{}", state: "ok", output: "", outputBytes: 0, durationMs: 0, startedAtMs: 0 },
      ],
    });
    const child = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "1111",
      status: "executing",
      items: [{ kind: "reasoning", id: "r1", text: "more", startedAtMs: 1 }],
    });
    const runs = [anchor, child];
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps).toHaveLength(1);
    expect(cps[0]!.savedFollowUp).toBe("1111");
    expect(cps[0]!.continued).toBe(true);
    expect(cps[0]!.active).toBe(false);
    expect(cps[0]!.active).toBe(false);
    const blocks = buildContinueStreamBlocks("run-1", [...anchor.items, ...child.items], runs);
    expect(blocks.some((b) => b.kind === "pause")).toBe(true);
  });

  it("never merges delegated sub-agent children into a stopped anchor", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "cancelled",
      items: [
        {
          kind: "tool",
          id: "t1",
          callId: "c1",
          toolName: "mcp",
          argumentsJson: "{}",
          state: "failed",
          output: "",
          outputBytes: 0,
          durationMs: 0,
          startedAtMs: 1,
        },
      ],
    });
    const sub = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: '# Handoff pack\n\n```json\n{}\n```\n\n## Your task\n\n写原型',
      status: "cancelled",
      items: [{ kind: "assistant", id: "a2", text: "sub work" }],
    });
    const runs = [anchor, sub];
    expect(isContinueMergedChildRun(sub, runs)).toBe(false);
    expect(continueMergedChildRuns("run-1", runs)).toHaveLength(0);
    expect(mergeContinueChainRun(anchor, runs).items).toHaveLength(1);
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps).toHaveLength(1); // anchor's own stop row only
    expect(cps[0]!.savedFollowUp).toBe(""); // no handoff prompt leaking into the follow-up box
  });

  it("never merges a mirrored delegated child whose prompt is a display title", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
    });
    // watchSubagent() 建的镜像行：prompt 是 subtaskModalPrompt(task)，**不带** `# Handoff pack`。
    const sub = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      subagent: true,
      prompt: "对仓库当前工作树做一次独立复验。",
      status: "completed",
      items: [
        { kind: "mediaRejected", id: "media-x-4", path: "read_file(pic.png", reason: "not_found" },
      ],
    });
    const runs = [anchor, sub];
    expect(isContinueMergedChildRun(sub, runs)).toBe(false);
    expect(continueMergedChildRuns("run-1", runs)).toHaveLength(0);
    // 子 run 自己的行（这里是 mediaRejected）不得被拼进主 run 的行里。
    expect(mergeContinueChainRun(anchor, runs).items.map((i) => i.kind)).toEqual(["budgetLimit"]);
  });

  it("still merges a real follow-up turn into a budget-paused anchor", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
    });
    const followUp = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "继续",
      status: "completed",
      items: [{ kind: "assistant", id: "a2", text: "done" }],
    });
    const runs = [anchor, followUp];
    expect(isContinueMergedChildRun(followUp, runs)).toBe(true);
    expect(mergeContinueChainRun(anchor, runs).items.map((i) => i.kind)).toEqual([
      "budgetLimit",
      "assistant",
    ]);
  });

  it("stops merging once the finished continue segment leaves the thread (real session 435d3a82)", () => {
    // 实测样本：435d3a82 预算暂停 → 647b7cbd 续跑（同样预算暂停）→ 21e1e1c6 续跑（正常跑完，
    // 自身没有暂停回执）→ 用户手打的一轮 6c418df2。旧判定沿 parentRunId 向上找到 647b7cbd 的暂停，
    // 把用户那一轮也当成续跑段：气泡消失、行被拼到上一轮结论后面；重开会话（replay）才恢复。
    const root = baseRun({
      runId: "435d3a82",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 1200, max: 1200, limitKind: "wall" }],
    });
    const firstContinue = baseRun({
      runId: "647b7cbd",
      parentRunId: "435d3a82",
      prompt: "continue",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b2", used: 1200, max: 1200, limitKind: "wall" }],
    });
    const secondContinue = baseRun({
      runId: "21e1e1c6",
      parentRunId: "647b7cbd",
      prompt: "continue",
      status: "completed",
      items: [{ kind: "assistant", id: "a1", text: "需要我接着做行级复用那一版改动？" }],
    });
    const followUp = baseRun({
      runId: "6c418df2",
      parentRunId: "21e1e1c6",
      prompt: "主任务是不是也有同样的问题？",
      status: "executing",
      items: [{ kind: "reasoning", id: "r1", text: "changed the calculator", startedAtMs: 1 }],
    });
    const runs = [root, firstContinue, secondContinue, followUp];

    // 两段续跑仍然折进锚点行（暂停 + 继续工作是一轮）。
    expect(isContinueMergedChildRun(secondContinue, runs)).toBe(true);
    expect(continueMergedChildRuns("435d3a82", runs).map((r) => r.runId)).toEqual([
      "647b7cbd",
      "21e1e1c6",
    ]);
    // 用户手打的那一轮是新一轮对话：自己成行，行不得被拼进上一轮。
    expect(isContinueMergedChildRun(followUp, runs)).toBe(false);
    const merged = mergeContinueChainRun(root, runs);
    expect(merged.items.map((i) => i.kind)).toEqual(["budgetLimit", "budgetLimit", "assistant"]);
    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["435d3a82", "6c418df2"]);
  });

  it("keeps the cancelled row after a session reload and gives the next turn its own row", () => {
    // 实测（黄山会话）：重开会话后恢复的行 `replay: true`。以前重启会把停止当成没发生，
    // 或者把下一句折进停掉的那一轮；现在停止是终态行 —— 取消标记留着，下一句自己成轮。
    const anchor = baseRun({
      runId: "run-1",
      status: "cancelled",
      replay: true,
      items: [{ kind: "assistant", id: "a1", text: "部分输出" }],
    });
    const followUp = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "1111",
      status: "completed",
      replay: true,
      items: [{ kind: "assistant", id: "a2", text: "done" }],
    });
    const runs = [anchor, followUp];

    expect(isUserStoppedRun(anchor)).toBe(true);
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps).toHaveLength(1);
    expect(cps[0]!.reason).toBe("cancelled");
    expect(cps[0]!.savedFollowUp).toBe("");
    expect(cps[0]!.continued).toBe(false);
    expect(cps[0]!.active).toBe(false);
    expect(isContinueMergedChildRun(followUp, runs)).toBe(false);
    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["run-1", "run-2"]);
  });

  it("renders a queue-interrupted send as a new turn, not a stopped→continued fold", () => {
    // 队列「立即发送」：旧任务被主动打断，新的一条是**新的一轮**。
    // 旧行为把它当成 user_stopped 的续跑，这句话的气泡被折进折叠区（只剩「已继续」）。
    const stopped = baseRun({
      runId: "run-1",
      status: "cancelled",
      items: [{ kind: "assistant", id: "a1", text: "部分输出" }],
    });
    const fresh = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "都OK吗？",
      status: "executing",
      items: [{ kind: "reasoning", id: "r1", text: "…", startedAtMs: 1 }],
    });
    const runs = [stopped, fresh];

    expect(isUserStoppedRun(stopped)).toBe(true);
    expect(isContinueMergedChildRun(fresh, runs)).toBe(false);
    // 停掉的那一轮留一条取消行，但不再等人点「继续工作」。
    const cps = continuePauseCheckpoints("run-1", runs);
    expect(cps).toHaveLength(1);
    expect(cps[0]!.reason).toBe("cancelled");
    expect(cps[0]!.active).toBe(false);
    expect(runContinueReason(stopped, runs)).toBeNull();
    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["run-1", "run-2"]);
  });

  it("does not invent a pause row for a replayed turn that finished cleanly", () => {
    const done = baseRun({
      runId: "run-1",
      status: "completed",
      replay: true,
      items: [{ kind: "assistant", id: "a1", text: "ok" }],
    });
    expect(isUserStoppedRun(done)).toBe(false);
    expect(continuePauseCheckpoints("run-1", [done])).toHaveLength(0);
  });

  it("still withholds the live resubscribe affordance from a stored stream error", () => {
    const failed = baseRun({
      runId: "run-1",
      status: "failed",
      replay: true,
      streamError: "connection reset",
      items: [{ kind: "assistant", id: "a1", text: "x" }],
    });
    expect(isStreamInterruptedRun(failed)).toBe(false);
    expect(continuePauseCheckpoints("run-1", [failed])).toHaveLength(0);
  });

  it("folds the whole continued turn's changes and usage into one row", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
      changes: {
        checkpointId: "cp-1",
        files: [{ path: "a.ts", kind: "modified", addedLines: 3, removedLines: 1, previousPath: "" }],
      },
      metrics: metrics(100, 10, 1_000, "deepseek"),
    });
    const child = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "continue",
      status: "completed",
      items: [{ kind: "assistant", id: "a2", text: "done" }],
      changes: {
        checkpointId: "cp-2",
        files: [
          { path: "a.ts", kind: "modified", addedLines: 2, removedLines: 1, previousPath: "" },
          { path: "b.ts", kind: "created", addedLines: 9, removedLines: 0, previousPath: "" },
        ],
      },
      metrics: metrics(200, 20, 500, ""),
    });
    const merged = mergeContinueChainRun(anchor, [anchor, child]);
    // 同一路径合并成一行（行数相加），后一段新增的路径也在；撤销指向最后一段的检查点。
    expect(merged.changes?.files.map((f) => [f.path, f.addedLines, f.removedLines])).toEqual([
      ["a.ts", 5, 2],
      ["b.ts", 9, 0],
    ]);
    expect(merged.changes?.checkpointId).toBe("cp-2");
    // 用量是两段相加：续跑段不是在锚点的数字里另算一份。
    expect(merged.metrics?.inputTokens).toBe(300);
    expect(merged.metrics?.outputTokens).toBe(30);
    expect(merged.metrics?.wallMs).toBe(1_500);
    expect(merged.metrics?.costUsdMicros).toBe(100);
    expect(merged.metrics?.profile).toBe("deepseek");
  });

  it("keeps the anchor's own record while the follow-up segment has none yet", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
      changes: {
        checkpointId: "cp-1",
        files: [{ path: "a.ts", kind: "modified", addedLines: 3, removedLines: 1, previousPath: "" }],
      },
      metrics: metrics(100, 10, 1_000, "deepseek"),
    });
    const live = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "继续",
      status: "executing",
      items: [{ kind: "assistant", id: "a2", text: "working" }],
    });
    const merged = mergeContinueChainRun(anchor, [anchor, live]);
    expect(merged.changes).toEqual(anchor.changes);
    expect(merged.metrics?.inputTokens).toBe(100);
  });

  it("rolls a segment's own rows up when the daemon sent no summary (stop / cancel path)", () => {
    const anchor = baseRun({
      runId: "run-1",
      status: "completed",
      items: [{ kind: "budgetLimit", id: "b1", used: 10, max: 10, limitKind: "tool" }],
      changes: {
        checkpointId: "cp-1",
        files: [{ path: "a.ts", kind: "modified", addedLines: 3, removedLines: 1, previousPath: "" }],
      },
    });
    // 用户接着又按了停：这一段是 cancelled，daemon 不发汇总，只有逐次的 filesChanged 行。
    const stopped = baseRun({
      runId: "run-2",
      parentRunId: "run-1",
      prompt: "继续",
      status: "cancelled",
      items: [
        {
          kind: "filesChanged",
          id: "fc-1",
          checkpointId: "cp-2",
          files: [{ path: "b.ts", kind: "created", addedLines: 4, removedLines: 0, previousPath: "" }],
          isSummary: false,
        },
      ],
    });
    const merged = mergeContinueChainRun(anchor, [anchor, stopped]);
    expect(merged.changes?.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
    expect(merged.changes?.checkpointId).toBe("cp-2");
  });
});

function metrics(input: number, output: number, wallMs: number, profile: string): NonNullable<RunView["metrics"]> {
  return {
    inputTokens: input,
    outputTokens: output,
    toolCalls: 1,
    wallMs,
    costUsdMicros: 50,
    cacheReadTokens: 7,
    cached: false,
    profile,
    modelCalls: 1,
  };
}
