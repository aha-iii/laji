import { describe, expect, it } from "vitest";

import {
  applyWordHighlightsToLines,
  diffCharPair,
  diffInlinePair,
  diffWordPair,
  tokenizeDiffWords,
  type WordDiffDisplayLine,
} from "../src/shared/word-diff";

describe("tokenizeDiffWords", () => {
  it("preserves whitespace runs", () => {
    expect(tokenizeDiffWords("a b\tc")).toEqual(["a", " ", "b", "\t", "c"]);
  });
});

describe("diffWordPair", () => {
  it("highlights only changed tokens in a modified line pair", () => {
    const oldText = "exceeded the 32 MiB gRPC limit";
    const newText = "exceeded the stream size limit";
    const { oldSegments, newSegments } = diffWordPair(oldText, newText);

    expect(oldSegments.filter((s) => s.highlight).map((s) => s.text).join("")).toContain("32");
    expect(oldSegments.filter((s) => s.highlight).map((s) => s.text).join("")).toContain("gRPC");
    expect(newSegments.filter((s) => s.highlight).map((s) => s.text).join("")).toContain("stream");
    expect(newSegments.filter((s) => !s.highlight).map((s) => s.text).join("")).toContain("exceeded");
    expect(newSegments.filter((s) => !s.highlight).map((s) => s.text).join("")).toContain("limit");
  });

  it("marks changed tokens and keeps shared whitespace unhighlighted", () => {
    const { oldSegments, newSegments } = diffWordPair("foo bar", "baz qux");
    expect(oldSegments.some((s) => s.highlight && s.text === "foo")).toBe(true);
    expect(oldSegments.some((s) => s.highlight && s.text === "bar")).toBe(true);
    expect(oldSegments.some((s) => !s.highlight && s.text === " ")).toBe(true);
    expect(newSegments.some((s) => s.highlight && s.text === "baz")).toBe(true);
    expect(newSegments.some((s) => s.highlight && s.text === "qux")).toBe(true);
  });

  it("marks nothing when texts match", () => {
    const text = "same line here";
    const { oldSegments, newSegments } = diffWordPair(text, text);
    expect(oldSegments.every((s) => !s.highlight)).toBe(true);
    expect(newSegments.every((s) => !s.highlight)).toBe(true);
  });
});

describe("diffCharPair", () => {
  it("highlights only inserted suffix on a single-token line", () => {
    const { oldSegments, newSegments } = diffCharPair("/**", "/**aaa");
    expect(oldSegments).toEqual([{ text: "/**", highlight: false }]);
    expect(newSegments).toEqual([
      { text: "/**", highlight: false },
      { text: "aaa", highlight: true },
    ]);
  });
});

describe("diffInlinePair", () => {
  it("uses character diff for single-token replace lines", () => {
    const { newSegments } = diffInlinePair("/**", "/**aaa");
    expect(newSegments.some((s) => s.highlight && s.text === "aaa")).toBe(true);
    expect(newSegments.some((s) => !s.highlight && s.text === "/**")).toBe(true);
  });

  it("keeps word diff for multi-token prose", () => {
    const { newSegments } = diffInlinePair("exceeded the 32 MiB limit", "exceeded the stream limit");
    expect(newSegments.some((s) => s.highlight && s.text.includes("stream"))).toBe(true);
    expect(newSegments.some((s) => !s.highlight && s.text.includes("exceeded"))).toBe(true);
  });
});

describe("applyWordHighlightsToLines", () => {
  it("pairs consecutive del/add lines only", () => {
    const lines: WordDiffDisplayLine[] = [
      { kind: "context" as const, text: " ctx" },
      { kind: "del" as const, text: "old word" },
      { kind: "add" as const, text: "new word" },
      { kind: "del" as const, text: "gone" },
    ];

    const out = applyWordHighlightsToLines(lines);
    expect(out[1]!.segments).toBeDefined();
    expect(out[2]!.segments).toBeDefined();
    expect(out[3]!.segments).toBeUndefined();
  });
});
