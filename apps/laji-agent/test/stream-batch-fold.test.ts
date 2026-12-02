import { describe, expect, it } from "vitest";

import { batchFoldSummary, firstSentence, groupPiecesByHeading } from "@laji/ui/stream-batch-title";
import type { StreamLineData } from "@laji/ui/activity-stream-group";

function toolLine(
  key: string,
  toolName: string,
  kind: "tool-plain" | "tool-running" = "tool-plain",
  intent?: string,
): StreamLineData {
  return {
    key,
    kind,
    tool: { toolName, argumentsJson: "{}", ...(intent ? { intent } : {}) },
    live: kind === "tool-running",
  } as unknown as StreamLineData;
}

function cmdLine(key: string, detail?: string, description?: string): StreamLineData {
  return {
    key,
    kind: "tool-cmd",
    detail,
    tool: {
      toolName: "builtin:run_terminal",
      argumentsJson: description ? JSON.stringify({ command: "npm run build", description }) : "{}",
    },
    live: false,
  } as unknown as StreamLineData;
}

describe("groupPiecesByHeading", () => {
  const isHeading = (p: string) => p.startsWith("note:");

  it("starts a batch at every heading, heading first in its own array", () => {
    const groups = groupPiecesByHeading(["note:a", "t1", "t2", "note:b", "t3"], isHeading);
    expect(groups).toEqual([["note:a", "t1", "t2"], ["note:b", "t3"]]);
  });

  it("keeps leading work that has no prose above it as an unheaded batch", () => {
    const groups = groupPiecesByHeading(["t1", "t2", "note:a", "t3"], isHeading);
    expect(groups).toEqual([["t1", "t2"], ["note:a", "t3"]]);
  });

  it("returns one batch per heading when nothing follows the last one", () => {
    expect(groupPiecesByHeading(["note:a"], isHeading)).toEqual([["note:a"]]);
    expect(groupPiecesByHeading([], isHeading)).toEqual([]);
  });
});

describe("firstSentence", () => {
  it("does not treat a version number's dot as the end of the sentence", () => {
    expect(firstSentence("等待并检查 2.0.13 打包进度", 40)).toBe("等待并检查 2.0.13 打包进度");
  });

  it("does not cut a file name at its dot", () => {
    expect(firstSentence("改 README.md 的标题", 40)).toBe("改 README.md 的标题");
  });

  it("still stops at a real sentence end", () => {
    expect(firstSentence("源码已同步完成。启动打包。", 40)).toBe("源码已同步完成");
    expect(firstSentence("Sync done. Start the build.", 40)).toBe("Sync done");
  });

  it("caps a run-on line with an ellipsis", () => {
    const out = firstSentence("跑".repeat(50), 10);
    expect(out).toBe(`${"跑".repeat(10)}…`);
  });
});

describe("batchFoldSummary", () => {
  it("counts the rows and lets the heaviest kind pick the icon", () => {
    const lines = [toolLine("a", "builtin:read_file"), toolLine("b", "builtin:read_file"), cmdLine("c", "$ npm test")];
    const summary = batchFoldSummary(lines);
    /** 条数最多者主导图标：两读一跑 = read。 */
    expect(summary.cat).toBe("read");
    expect(summary.steps).toBe(3);
    expect(summary.live).toBe(false);
  });

  it("takes the title the model itself wrote (`intent`)", () => {
    const lines = [
      toolLine("a", "builtin:apply_patch", "tool-plain", "换统一图标"),
      toolLine("b", "builtin:read_file"),
    ];
    expect(batchFoldSummary(lines).summary).toBe("换统一图标");
  });

  it("never borrows the narration — no intent means no title", () => {
    expect(batchFoldSummary([toolLine("a", "builtin:apply_patch")]).summary).toBe("");
  });

  it("does not borrow the command summary — a bare shell row still falls back to the placeholder", () => {
    /** 命令摘要（`detail`）不是意图；没写 intent 也没写 description 时走「继续处理任务」。 */
    const summary = batchFoldSummary([cmdLine("a", "Check free memory before a release build")]);
    expect(summary.summary).toBe("");
    expect(summary.hasWork).toBe(true);
  });

  it("takes the shell's own description when the model wrote no intent", () => {
    /** 用户口径：`intent || description || 命令`——description 是模型写的一句话，算标题。 */
    const summary = batchFoldSummary([cmdLine("a", "$deadline = (Get-Date)", "等待构建任务收尾")]);
    expect(summary.summary).toBe("等待构建任务收尾");
  });

  it("prefers the model's intent over the shell description", () => {
    const lines = [cmdLine("a", "Check free memory before a release build"), toolLine("b", "builtin:grep", "tool-plain", "查内存")];
    expect(batchFoldSummary(lines).summary).toBe("查内存");
  });

  it("follows the latest call so the head keeps saying what is now running", () => {
    const lines = [
      toolLine("a", "builtin:read_file", "tool-plain", "读当前胶囊样式"),
      toolLine("b", "builtin:apply_patch", "tool-running", "去掉描边框"),
    ];
    expect(batchFoldSummary(lines).summary).toBe("去掉描边框");
  });

  it("follows the running call even when it is not the last row", () => {
    const lines = [
      toolLine("a", "builtin:read_file", "tool-plain", "读样式"),
      toolLine("b", "builtin:apply_patch", "tool-running", "去掉描边框"),
      cmdLine("c", "$ ls"),
    ];
    expect(batchFoldSummary(lines).summary).toBe("去掉描边框");
  });

  it("settles on the last intent once nothing is running", () => {
    const lines = [
      toolLine("a", "builtin:read_file", "tool-plain", "读样式"),
      toolLine("b", "builtin:apply_patch", "tool-plain", "改完了"),
    ];
    expect(batchFoldSummary(lines).summary).toBe("改完了");
  });

  it("skips calls without an intent and uses the latest one that has it", () => {
    const lines = [toolLine("a", "builtin:grep", "tool-plain", "搜折叠条"), toolLine("b", "builtin:read_file")];
    expect(batchFoldSummary(lines).summary).toBe("搜折叠条");
  });

  it("trims a long intent rather than wrapping the row", () => {
    const summary = batchFoldSummary([toolLine("a", "builtin:read_file", "tool-plain", `${'甲'.repeat(80)}。`)]);
    expect(summary.summary.endsWith("…")).toBe(true);
    expect(Array.from(summary.summary).length).toBe(41);
  });

  it("marks the batch live while a row is still running", () => {
    const summary = batchFoldSummary([toolLine("a", "builtin:read_file"), toolLine("b", "builtin:read_file", "tool-running")]);
    expect(summary.live).toBe(true);
    expect(summary.cat).toBe("read");
  });

  it("breaks an icon tie from shell towards tool", () => {
    const summary = batchFoldSummary([toolLine("a", "builtin:grep"), toolLine("b", "builtin:list_dir")]);
    /** 平手按 shell→write→search→read 取靠前者。 */
    expect(summary.cat).toBe("search");
  });

  it("counts unrecognised tools as generic tool calls", () => {
    expect(batchFoldSummary([toolLine("a", "something_else")]).cat).toBe("tool");
  });

  it("has no title when no call in the batch wrote an intent", () => {
    /** 没标题时靠 `hasWork` 决定折不折（见 ActivityStreamFeed）：头先挂占位，标题到了再换。 */
    expect(batchFoldSummary([toolLine("a", "builtin:read_file"), toolLine("b", "builtin:grep")]).summary).toBe("");
  });

  it("still folds a tool batch that has no title yet", () => {
    /** live 的一瞬：工具卡已经到了，带 intent 的参数还没来 —— 必须折，否则顶层卡片先裸现。 */
    const summary = batchFoldSummary([toolLine("a", "builtin:write_file", "tool-running")]);
    expect(summary.summary).toBe("");
    expect(summary.hasWork).toBe(true);
  });

  it("leaves a pure-think batch flat", () => {
    const lines = [{ key: "t", kind: "reasoning" as const, words: 12, text: "想一下", live: true }];
    expect(batchFoldSummary(lines).hasWork).toBe(false);
  });

  it("leaves the narration outside every group it introduces", () => {
    /** 第一件是叙述 → 它是正文，剩下 3 件才是折叠体的内容。 */
    const isNote = (p: string) => p.startsWith("note:");
    const groups = groupPiecesByHeading(["note:a", "t1", "t2", "t3", "note:b", "t4"], isNote);
    expect(groups).toEqual([["note:a", "t1", "t2", "t3"], ["note:b", "t4"]]);
    const body = batchFoldSummary(groups[0]!.slice(1).map((key) => toolLine(key, "builtin:read_file")));
    expect(body.steps).toBe(3);
  });
});
