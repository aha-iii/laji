import { describe, expect, it } from "vitest";

import { classifyDiffLine, computeProposedContent, diffStats, parseUnifiedDiff, splitUnifiedDiff, unifiedDiffFromTexts } from "../src/shared/diff";

const SAMPLE = [
  "--- a/src/lib.rs",
  "+++ b/src/lib.rs",
  "@@ -1,3 +1,4 @@",
  " fn main() {",
  '-    println!("hi");',
  '+    println!("hello");',
  "+    // added",
  " }",
  "",
].join("\n");

describe("classifyDiffLine", () => {
  it("distinguishes headers from add/del lines", () => {
    expect(classifyDiffLine("--- a/x")).toBe("header");
    expect(classifyDiffLine("+++ b/x")).toBe("header");
    expect(classifyDiffLine("+x")).toBe("add");
    expect(classifyDiffLine("-x")).toBe("del");
    expect(classifyDiffLine("@@ -1 +1 @@")).toBe("hunk");
    expect(classifyDiffLine(" ctx")).toBe("context");
    expect(classifyDiffLine("diff --git a b")).toBe("meta");
    expect(classifyDiffLine("\\ No newline at end of file")).toBe("meta");
  });

  it("treats a lone ---/+++ without trailing space as del/add (content lines)", () => {
    expect(classifyDiffLine("---")).toBe("del");
    expect(classifyDiffLine("+++")).toBe("add");
  });
});

describe("parseUnifiedDiff / diffStats", () => {
  it("parses lines and counts additions/removals", () => {
    const lines = parseUnifiedDiff(SAMPLE);
    expect(lines.map((l) => l.kind)).toEqual(["header", "header", "hunk", "context", "del", "add", "add", "context"]);
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 });
  });

  it("returns [] for empty input and handles CRLF", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("@@ -1 +1 @@\r\n-a\r\n+b\r\n").map((l) => l.kind)).toEqual(["hunk", "del", "add"]);
  });
});

describe("splitUnifiedDiff", () => {
  it("reconstructs before/after fragments", () => {
    const sides = splitUnifiedDiff(SAMPLE);
    expect(sides).not.toBeNull();
    expect(sides?.before).toBe(['fn main() {', '    println!("hi");', "}"].join("\n"));
    expect(sides?.after).toBe(['fn main() {', '    println!("hello");', "    // added", "}"].join("\n"));
  });

  it("returns null without hunks", () => {
    expect(splitUnifiedDiff("just text")).toBeNull();
  });
});

describe("unifiedDiffFromTexts", () => {
  it("keeps unchanged lines as context instead of del+add pairs", () => {
    const diff = unifiedDiffFromTexts(
      "/** comment */\nimport { parseArgs",
      "/** comment 1234 */\n/** new */\nimport { parseArgs",
    );
    expect(diff).toContain("-/** comment */");
    expect(diff).toContain("+/** comment 1234 */");
    expect(diff).toContain("+/** new */");
    expect(diff).toContain(" import { parseArgs");
    expect(diff).not.toMatch(/^\+import \{ parseArgs/m);
  });

  it("highlights single-line replacements for word-diff pairing", () => {
    const diff = unifiedDiffFromTexts(
      'msg: "exceeded the 32 MiB gRPC limit"',
      'msg: "exceeded the stream size limit"',
    );
    expect(diff).toContain('-msg: "exceeded the 32 MiB gRPC limit"');
    expect(diff).toContain('+msg: "exceeded the stream size limit"');
  });
});

describe("computeProposedContent", () => {
  it("write_file returns the content argument regardless of current file", () => {
    expect(computeProposedContent("builtin:write_file", JSON.stringify({ path: "a", content: "new" }), null)).toBe("new");
    expect(computeProposedContent("builtin:write_file", JSON.stringify({ path: "a" }), "old")).toBeNull();
  });

  it("apply_patch replaces unique hunks in order", () => {
    const args = JSON.stringify({
      path: "a.rs",
      hunks: [
        { old: "let a = 1;", new: "let a = 2;" },
        { old: "// end", new: "// done" },
      ],
    });
    expect(computeProposedContent("builtin:apply_patch", args, "let a = 1;\n// end\n")).toBe("let a = 2;\n// done\n");
  });

  it("apply_patch fails on missing, ambiguous or empty `old`", () => {
    const missing = JSON.stringify({ hunks: [{ old: "zzz", new: "y" }] });
    const ambiguous = JSON.stringify({ hunks: [{ old: "a", new: "y" }] });
    const empty = JSON.stringify({ hunks: [{ old: "", new: "y" }] });
    expect(computeProposedContent("builtin:apply_patch", missing, "abc")).toBeNull();
    expect(computeProposedContent("builtin:apply_patch", ambiguous, "aa")).toBeNull();
    expect(computeProposedContent("builtin:apply_patch", empty, "aa")).toBeNull();
    expect(computeProposedContent("builtin:apply_patch", missing, null)).toBeNull();
  });

  it("returns null for unknown tools and malformed JSON", () => {
    expect(computeProposedContent("builtin:run_terminal", "{}", "")).toBeNull();
    expect(computeProposedContent("builtin:write_file", "{oops", "")).toBeNull();
  });
});
