import { describe, expect, it } from "vitest";

import { groupFileExploreLines, type StreamLineData } from "../../../packages/laji-ui/src/activity-stream-group";

function readLine(key: string, path: string): StreamLineData {
  return {
    key,
    kind: "tool-plain",
    label: "Read",
    detail: path,
    path,
    faded: true,
    failed: false,
    tool: {
      kind: "tool",
      id: key,
      callId: key,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
    },
  };
}

function grepLine(key: string, pattern: string): StreamLineData {
  return {
    key,
    kind: "tool-plain",
    label: "Grepped",
    detail: pattern,
    faded: true,
    failed: false,
    tool: {
      kind: "tool",
      id: key,
      callId: key,
      toolName: "builtin:grep",
      argumentsJson: JSON.stringify({ pattern }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
    },
  };
}

describe("groupFileExploreLines", () => {
  it("folds consecutive explore steps into one group (Cursor-style)", () => {
    const lines = [
      readLine("r1", "/src/a.ts"),
      grepLine("g1", "pinglose"),
      readLine("r2", "/src/b.ts"),
    ];
    const blocks = groupFileExploreLines(lines);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "file-explore", readCount: 2, searchCount: 1 });
  });

  it("folds a lone explore step into a single file-explore block", () => {
    const blocks = groupFileExploreLines([grepLine("g1", "pinglose")]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("file-explore");
  });

  it("folds a lone explore step when minInline is 0 (legacy fold-all)", () => {
    const blocks = groupFileExploreLines([grepLine("g1", "pinglose")], { minInline: 0 });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "file-explore", searchCount: 1 });
  });

  it("keeps explore steps inline when flatExplore is set (Cursor)", () => {
    const lines = [readLine("r1", "/src/a.ts"), grepLine("g1", "pinglose"), readLine("r2", "/src/b.ts")];
    const blocks = groupFileExploreLines(lines, { flatExplore: true });
    expect(blocks).toHaveLength(3);
    expect(blocks.every((b) => b.kind === "line")).toBe(true);
  });

  it("folds very large explore batches", () => {
    const lines: StreamLineData[] = [];
    for (let i = 0; i < 30; i++) {
      lines.push(grepLine(`g${i}`, `pat${i}`));
    }
    const blocks = groupFileExploreLines(lines);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "file-explore", searchCount: 30 });
  });
});
