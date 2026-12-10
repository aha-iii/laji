import { describe, expect, it } from "vitest";

import {
  buildWriteDiffViewModel,
  resolveWritePreview,
  splitDiffHunks,
} from "../../../packages/laji-ui/src/file-change-preview";

describe("resolveWritePreview fallback diff", () => {
  it("synthesizes context-aware hunks from apply_patch arguments", () => {
    const args = JSON.stringify({
      path: "src/stream-tool-labels.ts",
      hunks: [
        {
          old: "/** comment */\nimport { parseArgs",
          new: "/** comment 1234 */\n/** new comment */\nimport { parseArgs",
        },
      ],
    });
    const preview = resolveWritePreview("builtin:apply_patch", args);
    const blocks = splitDiffHunks(preview);
    expect(blocks.length).toBeGreaterThan(0);

    const lines = blocks[0]!.lines;
    const ctx = lines.find((l) => l.kind === "context" && l.text.includes("import { parseArgs"));
    expect(ctx).toBeDefined();
    expect(lines.some((l) => l.kind === "del" && l.text.includes("comment"))).toBe(true);
    expect(lines.some((l) => l.kind === "add" && l.text.includes("1234"))).toBe(true);
  });

  it("prefers writePreview from tool_started over argument synthesis", () => {
    const daemonPreview = [
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const preview = resolveWritePreview(
      "builtin:apply_patch",
      JSON.stringify({ path: "x.ts", hunks: [{ old: "a", new: "b" }] }),
      undefined,
      "patched x.ts",
      daemonPreview,
    );
    expect(preview).toBe(daemonPreview);
  });
});

describe("splitDiffHunks write inline expand", () => {
  it("retains trimmed context slices for gap expand", () => {
    const body: string[] = ["--- a/x.ts", "+++ b/x.ts", "@@ -50,10 +50,11 @@"];
    for (let i = 1; i <= 48; i++) body.push(` ctx-${i}`);
    body.push("-old line", "+new line");
    for (let i = 1; i <= 8; i++) body.push(` tail-${i}`);
    const blocks = splitDiffHunks(body.join("\n"));
    expect(blocks.length).toBe(1);
    const hunk = blocks[0]!;
    expect((hunk.linesBefore?.length ?? 0) + (hunk.linesAfter?.length ?? 0)).toBeGreaterThan(0);
    const folded = buildWriteDiffViewModel(hunk, "folded");
    expect(folded.segments.some((s) => s.kind === "gap")).toBe(true);
    const expanded = buildWriteDiffViewModel(hunk, "context");
    expect(expanded.segments.some((s) => s.kind === "gap")).toBe(false);
    const lineSeg = expanded.segments.find((s) => s.kind === "lines");
    expect(lineSeg?.kind === "lines" && lineSeg.lines.length).toBeGreaterThan(hunk.lines.length);
  });
});
