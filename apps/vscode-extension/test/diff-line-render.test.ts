import { describe, expect, it } from "vitest";

import { splitDiffHunks } from "../../../packages/laji-ui/src/file-change-preview";
import { renderDiffLineHtml } from "../../../packages/laji-ui/src/diff-line-render";

describe("renderDiffLineHtml", () => {
  it("wraps changed word segments in file-diff-chg for paired del/add lines", () => {
    const diff = [
      "--- a/App.java",
      "+++ b/App.java",
      "@@ -21,1 +21,1 @@",
      '-return "33244";',
      '+return "33143";',
    ].join("\n");

    const lines = splitDiffHunks(diff)[0]!.lines;
    const del = lines.find((l) => l.kind === "del")!;
    const add = lines.find((l) => l.kind === "add")!;

    expect(renderDiffLineHtml(del, "java")).toContain('<span class="file-diff-chg">');
    expect(renderDiffLineHtml(del, "java")).toContain("44");
    expect(renderDiffLineHtml(add, "java")).toContain('<span class="file-diff-chg">');
    expect(renderDiffLineHtml(add, "java")).toContain("43");
  });

  it("falls back to full-line highlight when there are no word segments", () => {
    const line = { kind: "context" as const, text: "  unchanged();" };
    const html = renderDiffLineHtml(line, "java");
    expect(html).not.toContain("file-diff-chg");
    expect(html).toContain("unchanged");
  });

  it("highlights the changed string literal for return value edits", () => {
    const diff = [
      "--- a/App.java",
      "+++ b/App.java",
      "@@ -21,1 +21,1 @@",
      '-return "111111";',
      '+return "11221";',
    ].join("\n");

    const lines = splitDiffHunks(diff)[0]!.lines;
    const delHtml = renderDiffLineHtml(lines.find((l) => l.kind === "del")!, "java");
    const addHtml = renderDiffLineHtml(lines.find((l) => l.kind === "add")!, "java");

    expect(delHtml).toContain('<span class="file-diff-chg">&quot;111111&quot;;</span>');
    expect(addHtml).toContain('<span class="file-diff-chg">&quot;11221&quot;;</span>');
    expect(delHtml).toContain("hljs-keyword");
    expect(delHtml.indexOf("hljs-keyword")).toBeLessThan(delHtml.indexOf("file-diff-chg"));
  });

  it("highlights only the inserted suffix on a single-token line", () => {
    const diff = ["--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "-/**", "+/**aaa"].join("\n");
    const add = splitDiffHunks(diff)[0]!.lines.find((l) => l.kind === "add")!;
    const html = renderDiffLineHtml(add, "typescript");
    expect(html).toContain('<span class="file-diff-chg">aaa</span>');
    expect(html.indexOf("/**")).toBeLessThan(html.indexOf("file-diff-chg"));
  });
});
