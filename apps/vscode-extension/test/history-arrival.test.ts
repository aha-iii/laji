import { describe, expect, it } from "vitest";

import type { RunView } from "@laji/client-core/shared/model";
import { hasPendingHistory, isRunAwaitingHistory } from "@laji/ui/history-arrival";

/**
 * 回归锁：`打开正在运行的会话，历史整块空白`。
 *
 * 「内容还没到位」必须按「终态 + 无行 + 无水位」判定，**不能**看 `RunView.replay` ——
 * 后者是来源标记（历史回放 / 本面板创建），一轮在本面板里跑完后永远是 `false`，而懒加载推迟
 * 与帧字节预算都会把终态轮次清成 `items: [], lastSeq: 0`。两者相撞会让整轮在时间线上消失
 * （既不给占位、也没有内容）。
 */
const BASE: Omit<RunView, "runId"> = {
  prompt: "x",
  parentRunId: null,
  mode: null,
  modelId: null,
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 0,
  replay: true,
  status: "completed",
  items: [],
  metrics: null,
  error: null,
  lastSeq: 0,
  endedAtMs: null,
  streamError: null,
  changes: null,
  restored: null,
  todos: [],
  contextBreakdown: null,
  queryRefined: null,
  lastCompaction: null,
};

const run = (over: Partial<RunView>): RunView => ({ ...BASE, runId: "r1", ...over });

describe("isRunAwaitingHistory", () => {
  it("骨架轮次（终态、无行、无水位）算「内容未到」", () => {
    expect(isRunAwaitingHistory(run({ status: "completed" }))).toBe(true);
    expect(isRunAwaitingHistory(run({ status: "failed" }))).toBe(true);
    expect(isRunAwaitingHistory(run({ status: "cancelled" }))).toBe(true);
  });

  it("本面板跑完、随后被懒加载/帧预算清空的轮次（replay=false）同样算「内容未到」", () => {
    // 修复前的判据（`run.replay && lastSeq === 0 && items.length === 0`）在这里返回 false：
    // 轮次既不给占位、也没有行，整轮从时间线上消失。
    expect(isRunAwaitingHistory(run({ status: "completed", replay: false, lastSeq: 0, items: [] }))).toBe(
      true,
    );
  });

  it("活着的轮次（非终态）不算 —— 占位不能盖在正在跑的那一行上", () => {
    for (const status of ["created", "executing", "awaiting_approval"] as const) {
      expect(isRunAwaitingHistory(run({ status }))).toBe(false);
    }
  });

  it("已经有行的终态轮次不算", () => {
    expect(isRunAwaitingHistory(run({ items: [{ kind: "event", id: "e1" } as never] }))).toBe(false);
  });

  it("水位已推进的终态轮次不算（读过了，只是没留下行）", () => {
    expect(isRunAwaitingHistory(run({ lastSeq: 7 }))).toBe(false);
  });
});

describe("hasPendingHistory", () => {
  const conv = (runs: RunView[]) => ({ runs });

  it("终态空格算「行在路上」", () => {
    expect(hasPendingHistory(conv([run({ runId: "a" })]))).toBe(true);
  });

  it("被推迟（deferred）的轮次不算「在路上」——没人请求过的历史不该被等待", () => {
    expect(hasPendingHistory(conv([run({ runId: "a" })]), new Set(["a"]))).toBe(false);
  });

  it("replay=false 的终态空格同样算「行在路上」", () => {
    expect(hasPendingHistory(conv([run({ runId: "a", replay: false })]))).toBe(true);
  });

  it("只有活着的轮次时不算 pending", () => {
    expect(hasPendingHistory(conv([run({ runId: "a", status: "executing" })]))).toBe(false);
  });
});
