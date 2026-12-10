import { describe, expect, it } from "vitest";

import { streamBlockKey, type StreamBlock } from "../../../packages/laji-ui/src/activity-stream-group";
import { buildActivityStreamBlocks } from "../../../packages/laji-ui/src/activity-stream-pipeline";
import { trailingExploreGroupKey, type StreamTailPiece } from "../../../packages/laji-ui/src/run-activity";
import type { RunItem } from "../src/shared/model";
import { exploreGroupTitle, exploreStepLabel } from "../../../packages/laji-ui/src/stream-tool-labels";
import {
  grepTool,
  readTool,
  shellTool,
  scenarioEditAwaiting,
  scenarioEditDone,
  scenarioEditOnly,
  scenarioEditRunning,
  scenarioReadExplore,
  scenarioReadInProgress,
  scenarioReadOnly,
  scenarioReadShellEdit,
  scenarioShellDone,
  scenarioShellOnly,
  scenarioShellRunning,
  writeTool,
} from "./activity-stream-fixtures";

/** Minimal i18n stubs — keys used by the Cursor activity stream pipeline. */
const t = (key: string, vars?: Record<string, string | number>): string => {
  switch (key) {
    case "stream.exploredPrefix":
      return "Explored";
    case "stream.exploreRead":
      return `Read ${vars?.name ?? ""}`;
    case "stream.exploreReadRange":
      return `Read ${vars?.name ?? ""} ${vars?.range ?? ""}`;
    case "stream.exploreReading":
      return `Reading ${vars?.name ?? ""}`;
    case "stream.exploreReadingRange":
      return `Reading ${vars?.name ?? ""} ${vars?.range ?? ""}`;
    case "stream.exploreReadVerb":
      return "Read";
    case "stream.exploreReadingVerb":
      return "Reading";
    case "stream.exploreGreppedIn":
      return `Grepped \`${vars?.pattern ?? ""}\` in ${vars?.scope ?? ""}`;
    case "stream.exploreGrepped":
      return `Grepped \`${vars?.pattern ?? ""}\``;
    case "stream.exploreGreppingIn":
      return `Grepping \`${vars?.pattern ?? ""}\` in ${vars?.scope ?? ""}`;
    case "stream.exploreGrepping":
      return `Grepping \`${vars?.pattern ?? ""}\``;
    case "stream.readFile":
      return "Read";
    case "stream.searched":
      return "Grepped";
    case "stream.searching":
      return "Grepping";
    case "stream.editFile":
      return "Edit";
    case "stream.failed":
      return "failed";
    default:
      return key;
  }
};

const tn = (key: string, n: number): string => {
  switch (key) {
    case "stream.exploreFilesOnly":
      return n === 1 ? "1 file" : `${n} files`;
    case "stream.exploreSearchesOnly":
      return n === 1 ? "1 search" : `${n} searches`;
    case "stream.thoughtFor":
      return `Thought for ${n}s`;
    default:
      return `${key}:${n}`;
  }
};

function blockKinds(blocks: StreamBlock[]): string[] {
  return blocks.map((b) => (b.kind === "file-explore" ? "file-explore" : b.line.kind));
}

function lineBlock(blocks: StreamBlock[], index: number) {
  const b = blocks[index];
  expect(b?.kind).toBe("line");
  if (b?.kind !== "line") throw new Error("expected line block");
  return b.line;
}

function exploreBlock(blocks: StreamBlock[], index: number) {
  const b = blocks[index];
  expect(b?.kind).toBe("file-explore");
  if (b?.kind !== "file-explore") throw new Error("expected file-explore block");
  return b;
}

/** Share/export path: coalesce thoughts + explore groups. */
const TERMINAL_COALESCE = { omitFinalAssistant: true as const, appendOnly: false as const };

function thoughtSeconds(block: StreamBlock): number | undefined {
  if (block.kind !== "line" || block.line.kind !== "reasoning") return undefined;
  const ms = block.line.durationMs;
  return ms !== undefined ? Math.round(ms / 1000) : undefined;
}

describe("Explore group live tail", () => {
  const piecesOf = (blocks: StreamBlock[]): StreamTailPiece[] => blocks.map((block) => ({ kind: "block", block }));

  it("passes the live head to the group that ends the feed", () => {
    const blocks = buildActivityStreamBlocks(scenarioReadExplore(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore"]);
    expect(trailingExploreGroupKey(piecesOf(blocks), true, false)).toBe(streamBlockKey(blocks[blocks.length - 1]!));
  });

  it("drops the live head once a completed shell row follows the group", () => {
    const blocks = buildActivityStreamBlocks(scenarioShellDone(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore", "tool-cmd"]);
    expect(trailingExploreGroupKey(piecesOf(blocks), true, false)).toBeNull();
  });
});

describe("Activity stream scenarios — read files", () => {
  it("scenario read-only: multi read + grep folds into one explore group", () => {
    const blocks = buildActivityStreamBlocks(scenarioReadOnly(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore"]);
    const group = exploreBlock(blocks, 1);
    expect(group.readCount).toBe(3);
    expect(group.searchCount).toBe(1);
    expect(exploreGroupTitle({ ...group, pathCount: group.paths.length, stepCount: group.lines.length, t, tn })).toBe(
      "Explored 3 files · 1 search",
    );
    expect(exploreStepLabel(group.lines[0]!, t)).toBe("Read activity-stream-pipeline.ts");
    expect(exploreStepLabel(group.lines[3]!, t)).toMatch(/^Grepped `flatExplore`/);
  });

  it("scenario read: in-progress reads stay as separate rows", () => {
    const { items, now } = scenarioReadInProgress();
    const blocks = buildActivityStreamBlocks(items, now, null, t, tn);
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-running"]);
    const reading = lineBlock(blocks, 2);
    expect(reading.kind).toBe("tool-running");
  });
});

describe("Activity stream scenarios — run script", () => {
  it("scenario shell-only: running terminal card without reads", () => {
    const { items, now } = scenarioShellOnly();
    const blocks = buildActivityStreamBlocks(items, now, null, t, tn);
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-wait"]);
    const shell = lineBlock(blocks, 1);
    expect(shell.kind).toBe("tool-wait");
    if (shell.kind === "tool-wait") {
      expect(shell.tool.state).toBe("running");
      expect(shell.tool.output).toContain("hello-nerve");
    }
  });

  it("scenario shell: running after read with partial vitest output", () => {
    const { items, now } = scenarioShellRunning();
    const blocks = buildActivityStreamBlocks(items, now, null, t, tn);
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-wait"]);
  });

  it("scenario shell: completed command row", () => {
    const blocks = buildActivityStreamBlocks(scenarioShellDone(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore", "tool-cmd"]);
  });
});

describe("Activity stream scenarios — edit file", () => {
  it("scenario edit-only: completed write with diff preview", () => {
    const blocks = buildActivityStreamBlocks(scenarioEditOnly(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore", "tool-write"]);
    const edit = lineBlock(blocks, 2);
    if (edit.kind === "tool-write") {
      expect(edit.preview).toContain("Explore step view");
    }
  });

  it("scenario edit: running write card after read", () => {
    const { items, now } = scenarioEditRunning();
    const blocks = buildActivityStreamBlocks(items, now, null, t, tn);
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-write"]);
    const edit = lineBlock(blocks, 2);
    if (edit.kind === "tool-write") {
      expect(edit.running).toBe(true);
      expect(edit.preview).toContain("Explore step view");
    }
  });

  it("scenario edit: awaiting approval keeps the write row (ApprovalCard renders from the run item)", () => {
    const blocks = buildActivityStreamBlocks(scenarioEditAwaiting(), 20_000, null, t, tn);
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-write"]);
  });
});

describe("Cursor activity stream — collapsible explore group (share/export coalesce)", () => {
  it("folds consecutive explore steps into one file-explore block", () => {
    const items = scenarioReadExplore();
    const blocks = buildActivityStreamBlocks(items, 50_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore"]);
    const group = exploreBlock(blocks, 1);
    expect(group.readCount).toBe(2);
    expect(exploreStepLabel(group.lines[0]!, t)).toBe("Read ActivityStreamFeed.tsx L1-120");
    expect(exploreStepLabel(group.lines[1]!, t)).toBe("Read ui-styles.css L668-719");
  });

  it("scenario: read → shell → edit (all completed)", () => {
    const blocks = buildActivityStreamBlocks(scenarioReadShellEdit(), 20_000, "a1", t, tn, TERMINAL_COALESCE);
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore", "tool-cmd", "tool-write"]);
  });

  it("folds consecutive explore steps when flatExplore is off (explicit)", () => {
    const items = [
      { kind: "reasoning" as const, id: "r1", text: "scan files", startedAtMs: 0 },
      readTool("t1", "FileChangeCard.tsx", { offset: 1, limit: 185, startedAtMs: 1_000 }),
      grepTool("t2", "file-change-card", 2_000),
      readTool("t3", "ui-styles.css", { offset: 668, limit: 50, startedAtMs: 3_000 }),
      { kind: "reasoning" as const, id: "r2", text: "apply edits", startedAtMs: 7_000 },
      readTool("t5", "ActivityStreamFeed.tsx", { offset: 1, limit: 100, startedAtMs: 8_000 }),
      grepTool("t6", "buildLines", 9_000),
      writeTool("t7", "stream-tool-labels.ts", { startedAtMs: 10_000 }),
    ];

    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, { flatExplore: false, appendOnly: false });
    expect(blockKinds(blocks)).toEqual(["reasoning", "file-explore", "reasoning", "file-explore", "tool-write"]);
  });
});

describe("Cursor activity stream — flat timeline (opt-in)", () => {
  it("renders each explore step as its own row when flatExplore is on", () => {
    const items = scenarioReadExplore();
    const blocks = buildActivityStreamBlocks(items, 50_000, "a1", t, tn, { flatExplore: true, ...TERMINAL_COALESCE });
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-plain", "tool-plain"]);
    expect(exploreStepLabel(lineBlock(blocks, 1), t)).toBe("Read ActivityStreamFeed.tsx L1-120");
    expect(exploreStepLabel(lineBlock(blocks, 2), t)).toBe("Read ui-styles.css L668-719");
  });

  it("computes Thought duration from first tool start", () => {
    const items = [
      { kind: "reasoning" as const, id: "r1", text: "phase one", startedAtMs: 0 },
      readTool("t1", "a.ts", { startedAtMs: 7_000 }),
      { kind: "reasoning" as const, id: "r2", text: "phase two", startedAtMs: 7_000 },
      readTool("t2", "b.ts", { startedAtMs: 23_000 }),
    ];

    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, { flatExplore: true });
    expect(thoughtSeconds(blocks[0]!)).toBe(7);
    expect(thoughtSeconds(blocks[2]!)).toBe(16);
  });
});

describe("thought summary labels", () => {
  it("formats completed thought duration like Cursor", () => {
    expect(tn("stream.thoughtFor", 7)).toBe("Thought for 7s");
    expect(tn("stream.thoughtFor", 16)).toBe("Thought for 16s");
  });
});

describe("live thought before tools", () => {
  it("keeps interim planning prose as a thought row after tools start", () => {
    const items: RunItem[] = [
      { kind: "assistant", id: "a-interim", text: "先读取相关文件，再运行测试。" },
      readTool("t1", "ActivityStreamFeed.tsx", { startedAtMs: 3_000 }),
    ];
    const blocks = buildActivityStreamBlocks(items, 10_000, null, t, tn);
    expect(blockKinds(blocks)[0]).toBe("interim");
    expect(blockKinds(blocks).slice(1)).toEqual(["tool-plain"]);
  });
});

describe("in-progress run — preserve steps across assistant prose", () => {
  it("keeps first read inline when assistant planning sits between two reads", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 },
      readTool("t-read-1", "ActivityStreamFeed.tsx", { offset: 1, limit: 120, startedAtMs: 1_000 }),
      { kind: "assistant", id: "a1", text: "第 1 步完成。继续第 2 步。" },
      readTool("t-read-2", "ui-styles.css", { offset: 668, limit: 52, startedAtMs: 2_000 }),
    ];
    const blocks = buildActivityStreamBlocks(items, 50_000, "a1", t, tn, { omitFinalAssistant: false });
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "interim", "tool-plain"]);
    expect(exploreStepLabel(lineBlock(blocks, 1), t)).toBe("Read ActivityStreamFeed.tsx L1-120");
    expect(exploreStepLabel(lineBlock(blocks, 3), t)).toBe("Read ui-styles.css L668-719");
  });

  it("live flatExplore: consecutive reads stay inline (no explore regroup flash)", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 },
      readTool("t-read-1", "ActivityStreamFeed.tsx", { offset: 1, limit: 120, startedAtMs: 1_000 }),
      readTool("t-read-2", "ui-styles.css", { offset: 668, limit: 52, startedAtMs: 2_000 }),
      grepTool("t-grep-1", "flatExplore", 3_000),
    ];
    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, {
      flatExplore: true,
      mergeInterim: true,
    });
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "tool-plain", "tool-plain"]);
    expect(exploreStepLabel(lineBlock(blocks, 1), t)).toBe("Read ActivityStreamFeed.tsx L1-120");
  });

  it("agent loop: each turn’s thought + tool stays visible (5-step E2E shape)", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "第 1 步：读 ActivityStreamFeed", startedAtMs: 0 },
      readTool("t-read-1", "ActivityStreamFeed.tsx", { offset: 1, limit: 120, startedAtMs: 1_000 }),
      { kind: "reasoning", id: "r2", text: "第 2 步：读 ui-styles", startedAtMs: 2_000 },
      readTool("t-read-2", "ui-styles.css", { offset: 668, limit: 52, startedAtMs: 3_000 }),
      { kind: "reasoning", id: "r3", text: "第 3 步：grep flatExplore", startedAtMs: 4_000 },
      grepTool("t-grep-1", "flatExplore", 5_000),
      { kind: "reasoning", id: "r4", text: "第 4 步：跑测试", startedAtMs: 6_000 },
      shellTool("t-sh-1", "npm test -- --run cursor-activity-stream", {
        startedAtMs: 7_000,
        output: "passed",
      }),
      { kind: "reasoning", id: "r5", text: "第 5 步：改 stream-tool-labels", startedAtMs: 11_000 },
      writeTool("t-w-1", "stream-tool-labels.ts", { startedAtMs: 12_000 }),
      { kind: "assistant", id: "a1", text: "五步均已完成。" },
    ];
    const blocks = buildActivityStreamBlocks(items, 50_000, "a1", t, tn, {
      flatExplore: true,
      mergeInterim: true,
      omitFinalAssistant: true,
    });
    expect(blockKinds(blocks)).toEqual([
      "reasoning",
      "tool-plain",
      "reasoning",
      "tool-plain",
      "reasoning",
      "tool-plain",
      "reasoning",
      "tool-cmd",
      "reasoning",
      "tool-write",
    ]);
    expect(exploreStepLabel(lineBlock(blocks, 1), t)).toBe("Read ActivityStreamFeed.tsx L1-120");
    expect(exploreStepLabel(lineBlock(blocks, 3), t)).toBe("Read ui-styles.css L668-719");
  });

  it("MANUAL_SCENARIOS.full step 1: plan thought, read, step-complete narration, next read", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "第 1 步：读取 ActivityStreamFeed.tsx 第 1-120 行", startedAtMs: 0 },
      readTool("t-read-1", "ActivityStreamFeed.tsx", { offset: 1, limit: 120, startedAtMs: 1_000 }),
      {
        kind: "assistant",
        id: "a-mid",
        text: "第 1 步完成。已读取 ActivityStreamFeed.tsx 第 2-120 行（垂直活动流组件…）。第 2 步：读取 ui-styles.css 第 668-720 行",
      },
      readTool("t-read-2", "ui-styles.css", { offset: 668, limit: 52, startedAtMs: 2_000 }),
    ];
    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, {
      omitFinalAssistant: false,
      terminal: true,
    });
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "interim", "tool-plain"]);
    expect(exploreStepLabel(lineBlock(blocks, 1), t)).toBe("Read ActivityStreamFeed.tsx L1-120");
    expect(exploreStepLabel(lineBlock(blocks, 3), t)).toBe("Read ui-styles.css L668-719");
  });

  it("default pipeline keeps each reasoning, tool, and interim row separate", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "step 1 plan", startedAtMs: 0 },
      grepTool("t-grep-1", "mergeRunTimeline", 1_000),
      { kind: "assistant", id: "a-mid", text: "step 1 done" },
      { kind: "reasoning", id: "r2", text: "step 2 plan", startedAtMs: 2_000 },
      readTool("t-read-1", "reducer.ts", { offset: 1, limit: 120, startedAtMs: 3_000 }),
    ];
    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, { terminal: false });
    expect(blockKinds(blocks)).toEqual(["reasoning", "tool-plain", "interim", "reasoning", "tool-plain"]);
  });

  it("streamBlockKey uses line.key for line blocks (avoids React 0-undefined duplicate keys)", () => {
    const read = readTool("tool-read-1", "session.ts", { offset: 255, limit: 130, startedAtMs: 1_000 });
    const grep = grepTool("tool-grep-1", "mergeRunTimeline", 2_000);
    const items: RunItem[] = [read, grep];
    const blocks = buildActivityStreamBlocks(items, 50_000, null, t, tn, { flatExplore: true });
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    const reactKeys = blocks.map((block, segIdx) => `${segIdx}-${streamBlockKey(block)}`);
    expect(new Set(reactKeys).size).toBe(reactKeys.length);
    expect(reactKeys.every((k) => !k.includes("undefined"))).toBe(true);
    for (const block of blocks) {
      if (block.kind === "line") {
        expect(streamBlockKey(block)).toBe(block.line.key);
      }
    }
  });
});
