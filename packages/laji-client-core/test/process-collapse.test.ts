import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROCESS_KEEP_RECENT_TURNS,
  initialProcessCollapsed,
  normalizeProcessKeepRecentTurns,
  turnIndexFromEnd,
  type ProcessCollapseRun,
} from "../src/shared/process-collapse";

function turns(count: number): ProcessCollapseRun[] {
  return Array.from({ length: count }, (_, i) => ({
    runId: `r${i + 1}`,
    parentRunId: null,
    createdAtMs: i * 1_000,
    status: "completed" as const,
  }));
}

describe("normalizeProcessKeepRecentTurns", () => {
  it("keeps integers, clamps to 0–50", () => {
    expect(normalizeProcessKeepRecentTurns(0)).toBe(0);
    expect(normalizeProcessKeepRecentTurns(3)).toBe(3);
    expect(normalizeProcessKeepRecentTurns(999)).toBe(50);
    expect(normalizeProcessKeepRecentTurns(-4)).toBe(0);
    expect(normalizeProcessKeepRecentTurns(2.4)).toBe(2);
  });

  it("falls back to the default for missing / non-numeric values", () => {
    expect(normalizeProcessKeepRecentTurns(undefined)).toBe(DEFAULT_PROCESS_KEEP_RECENT_TURNS);
    expect(normalizeProcessKeepRecentTurns("5")).toBe(DEFAULT_PROCESS_KEEP_RECENT_TURNS);
    expect(normalizeProcessKeepRecentTurns(Number.NaN)).toBe(DEFAULT_PROCESS_KEEP_RECENT_TURNS);
  });
});

describe("turnIndexFromEnd", () => {
  it("counts the turns it is given, newest last", () => {
    const runs = turns(3);
    expect(turnIndexFromEnd("r3", runs)).toBe(0);
    expect(turnIndexFromEnd("r2", runs)).toBe(1);
    expect(turnIndexFromEnd("r1", runs)).toBe(2);
  });

  it("does not mutate the caller's array", () => {
    const runs = turns(3);
    const before = runs.map((r) => r.runId);
    turnIndexFromEnd("r1", runs);
    expect(runs.map((r) => r.runId)).toEqual(before);
  });

  it("returns null for a run outside the given turns", () => {
    expect(turnIndexFromEnd("nope", turns(2))).toBeNull();
  });
});

describe("initialProcessCollapsed", () => {
  const prefs = { processDefaultCollapsed: true, processKeepRecentTurns: 1 };

  it("switch off → never collapses", () => {
    const runs = turns(6);
    expect(initialProcessCollapsed(runs[0]!, runs, { ...prefs, processDefaultCollapsed: false })).toBe(false);
    expect(initialProcessCollapsed(runs[0]!, runs, undefined)).toBe(false);
  });

  it("keeps the newest M turns expanded and collapses the older ones", () => {
    const runs = turns(6);
    // 倒数位置：r6=0 … r1=5；M=1 → 只有 r6 展开
    expect(runs.map((r) => initialProcessCollapsed(r, runs, prefs))).toEqual([
      true, true, true, true, true, false,
    ]);
  });

  it("M = 1：单轮会话保持展开，两轮会话折更早那轮", () => {
    const runs = turns(1);
    expect(initialProcessCollapsed(runs[0]!, runs, prefs)).toBe(false);
    const two = turns(2);
    expect(initialProcessCollapsed(two[0]!, two, prefs)).toBe(true);
    expect(initialProcessCollapsed(two[1]!, two, prefs)).toBe(false);
  });

  it("M = 0 collapses every finished turn", () => {
    const runs = turns(3);
    expect(runs.every((r) => initialProcessCollapsed(r, runs, { ...prefs, processKeepRecentTurns: 0 }))).toBe(true);
  });

  it("M = 5 keeps the 5 newest turns expanded", () => {
    const runs = turns(6);
    expect(initialProcessCollapsed(runs[0]!, runs, { ...prefs, processKeepRecentTurns: 5 })).toBe(true);
    expect(initialProcessCollapsed(runs[1]!, runs, { ...prefs, processKeepRecentTurns: 5 })).toBe(false);
  });

  it("never auto-collapses a running, awaiting or failed turn", () => {
    const runs = turns(4);
    const failed: ProcessCollapseRun = { ...runs[0]!, status: "failed" };
    expect(initialProcessCollapsed(failed, [failed, ...runs.slice(1)], prefs)).toBe(false);
    const awaiting: ProcessCollapseRun = { ...runs[0]!, status: "awaiting" };
    expect(initialProcessCollapsed(awaiting, [awaiting, ...runs.slice(1)], prefs)).toBe(false);
    const running: ProcessCollapseRun = { ...runs[0]!, status: "executing" };
    expect(initialProcessCollapsed(running, [running, ...runs.slice(1)], prefs)).toBe(false);
  });

  it("counts follow-up children as turns (regression: 2026-10-11 多轮会话全展开)", () => {
    // 桌面会话的实形：后续轮都是子轮（parentRunId 指向前一轮）
    const chain: ProcessCollapseRun[] = [
      { runId: "r1", parentRunId: null, createdAtMs: 0, status: "completed" },
      { runId: "r2", parentRunId: "r1", createdAtMs: 1_000, status: "completed" },
      { runId: "r3", parentRunId: "r2", createdAtMs: 2_000, status: "completed" },
    ];
    // M=1 → 只有最后一轮展开；早先拿 !parentRunId 当「轮」，两轮子轮全部算成 null → 每轮都展开
    expect(chain.map((r) => initialProcessCollapsed(r, chain, prefs))).toEqual([true, true, false]);
  });

  it("子 agent / 并行分支不进窗口（调用方按 visibleRunsOf 先滤）", () => {
    // 时间线渲染的轮 = r1、r2；child 是子 agent 镜像行，br 是并行分支 —— 都不单独成轮
    const turnsOnScreen: ProcessCollapseRun[] = [
      { runId: "r1", parentRunId: null, createdAtMs: 0, status: "completed" },
      { runId: "r2", parentRunId: "r1", createdAtMs: 1_000, status: "completed" },
    ];
    expect(initialProcessCollapsed(turnsOnScreen[0]!, turnsOnScreen, prefs)).toBe(true);
    expect(initialProcessCollapsed(turnsOnScreen[1]!, turnsOnScreen, prefs)).toBe(false);
  });
});
