import { describe, expect, it } from "vitest";

import { splitDiffHunks } from "../../../packages/laji-ui/src/file-change-preview";

describe("splitDiffHunks word highlights", () => {
  it("attaches highlight segments to paired del/add lines", () => {
    const diff = [
      "--- a/en.ts",
      "+++ b/en.ts",
      "@@ -1,1 +1,1 @@",
      '-msg: "exceeded the 32 MiB gRPC limit"',
      '+msg: "exceeded the stream size limit"',
    ].join("\n");

    const blocks = splitDiffHunks(diff);
    expect(blocks).toHaveLength(1);

    const lines = blocks[0]!.lines;
    const del = lines.find((l) => l.kind === "del");
    const add = lines.find((l) => l.kind === "add");

    expect(del?.segments?.some((s) => s.highlight && s.text.includes("32"))).toBe(true);
    expect(add?.segments?.some((s) => s.highlight && s.text.includes("stream"))).toBe(true);
    expect(del?.segments?.some((s) => !s.highlight && s.text.includes("exceeded"))).toBe(true);
  });

  it("highlights only inserted chars when a single-token line grows", () => {
    const diff = ["--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "-/**", "+/**aaa"].join("\n");
    const lines = splitDiffHunks(diff)[0]!.lines;
    const add = lines.find((l) => l.kind === "add");
    expect(add?.segments).toEqual([
      { text: "/**", highlight: false },
      { text: "aaa", highlight: true },
    ]);
  });

  it("assigns gutter line numbers from @@ hunk headers", () => {
    const diff = [
      "--- a/App.java",
      "+++ b/App.java",
      "@@ -20,3 +20,3 @@",
      " context",
      '-return "333";',
      '+return "33244";',
    ].join("\n");
    const lines = splitDiffHunks(diff)[0]!.lines;
    expect(lines.find((l) => l.kind === "context")?.lineNo).toBe(20);
    expect(lines.find((l) => l.kind === "del")?.lineNo).toBe(21);
    expect(lines.find((l) => l.kind === "add")?.lineNo).toBe(21);
  });
});
