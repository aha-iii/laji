import { describe, expect, it } from "vitest";

import { buildWriteDiffViewModel, type DiffHunkBlock } from "../../../packages/laji-ui/src/file-change-preview";

describe("buildWriteDiffViewModel", () => {
  it("inserts gap row before visible lines when leading context was trimmed", () => {
    const hunk: DiffHunkBlock = {
      added: 1,
      removed: 1,
      leadingHiddenContext: 5,
      linesBefore: [{ kind: "context", text: "hidden", lineNo: 55 }],
      lines: [
        { kind: "context", text: "ctx", lineNo: 58 },
        { kind: "del", text: "old", lineNo: 59 },
        { kind: "add", text: "new", lineNo: 59 },
      ],
    };
    const view = buildWriteDiffViewModel(hunk, "folded");
    expect(view.segments[0]).toMatchObject({ kind: "gap", placement: "before", hiddenLines: 1 });
    expect(view.segments[1]?.kind).toBe("lines");
  });

  it("merges trimmed context on context phase", () => {
    const hunk: DiffHunkBlock = {
      added: 1,
      removed: 0,
      linesBefore: [{ kind: "context", text: "before", lineNo: 1 }],
      lines: [{ kind: "add", text: "x", lineNo: 2 }],
      linesAfter: [{ kind: "context", text: "after", lineNo: 3 }],
    };
    const view = buildWriteDiffViewModel(hunk, "context");
    expect(view.segments).toEqual([
      { kind: "lines", lines: [hunk.linesBefore![0], hunk.lines[0], hunk.linesAfter![0]] },
    ]);
  });

  it("returns only lines when fully expanded", () => {
    const hunk: DiffHunkBlock = {
      added: 1,
      removed: 0,
      leadingHiddenContext: 3,
      lines: [{ kind: "add", text: "x", lineNo: 1 }],
    };
    const view = buildWriteDiffViewModel(hunk, "all");
    expect(view.segments).toEqual([{ kind: "lines", lines: hunk.lines }]);
  });
});
