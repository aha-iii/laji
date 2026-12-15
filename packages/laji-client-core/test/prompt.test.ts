import { describe, expect, it } from "vitest";

import {
  composePrompt,
  composeReferenceFolders,
  parseReferenceFolderEntries,
  parseReferenceFolders,
  stripReferenceFolders,
  splitReferenceFolderBlock,
  buildContextHintsPathsForWire,
  explicitPathsForWire,
  extractMentionPaths,
  insertMention,
  mentionAtCursor,
  parsePrompt,
  parseSkillWirePath,
  mergeRunDisplayAttachmentPaths,
  partitionAttachmentPaths,
  partitionExplicitPathsForDisplay,
  SELECTION_MAX_CHARS,
  stripMentions,
  stripAttachmentMentions,
  skillWirePaths,
  toSelectionHint,
} from "../src/shared/prompt";

describe("parsePrompt (@path mentions)", () => {
  it("extracts mentions and strips the marker from the text", () => {
    const r = parsePrompt("fix the bug in @src/lib.rs and update @README.md");
    expect(r.explicitPaths).toEqual(["src/lib.rs", "README.md"]);
    expect(r.text).toBe("fix the bug in src/lib.rs and update README.md");
  });

  it("drops trailing punctuation from the path but keeps it in the text", () => {
    const r = parsePrompt("look at @src/main.ts, then @docs/a.md.");
    expect(r.explicitPaths).toEqual(["src/main.ts", "docs/a.md"]);
    expect(r.text).toBe("look at src/main.ts, then docs/a.md.");
  });

  it("ignores emails and mid-word @", () => {
    const r = parsePrompt("mail me at bob@example.com about a@b");
    expect(r.explicitPaths).toEqual([]);
    expect(r.text).toBe("mail me at bob@example.com about a@b");
  });

  it("ignores absolute paths and chat-style handles, de-duplicates", () => {
    const r = parsePrompt("@here @/etc/passwd @C:\\x\\y @src/a.ts @src/a.ts");
    expect(r.explicitPaths).toEqual(["src/a.ts"]);
    expect(r.text).toBe("@here @/etc/passwd @C:\\x\\y src/a.ts src/a.ts");
  });

  it("handles a mention at the very start and multi-line prompts", () => {
    const r = parsePrompt("@Cargo.toml\nbump version");
    expect(r.explicitPaths).toEqual(["Cargo.toml"]);
    expect(r.text).toBe("Cargo.toml\nbump version");
  });

  it("leaves a lone @ untouched", () => {
    expect(parsePrompt("what is @ ?")).toEqual({
      text: "what is @ ?",
      explicitPaths: [],
      symbolNames: [],
      codeRanges: [],
    });
  });

  it("keeps pasted annotations as prose instead of dead file chips", () => {
    const source =
      '@FunctionInfo(name = McpQueryWorkReportRequst.REQUEST_NAME, description = "查询")';
    const r = parsePrompt(`这个情况，最终注册的 bean 名是啥 ${source}`);
    expect(r.explicitPaths).toEqual([]);
    expect(r.text).toBe(`这个情况，最终注册的 bean 名是啥 ${source}`);
    expect(extractMentionPaths(`${source} 上的注解`)).toEqual([]);
  });

  it("extracts @symbol and @path line ranges", () => {
    const r = parsePrompt("fix @symbol:ContextBudget in @src/a.rs:2-4");
    expect(r.symbolNames).toEqual(["ContextBudget"]);
    expect(r.codeRanges).toEqual([{ path: "src/a.rs", startLine: 2, endLine: 4 }]);
    expect(r.text).toBe("fix ContextBudget in src/a.rs:2-4");
    expect(explicitPathsForWire(r)).toEqual([
      "sym:ContextBudget",
      "range:src/a.rs#2-4",
    ]);
  });

  it("extracts github-style line ranges", () => {
    const r = parsePrompt("see @lib.rs#L10-L20");
    expect(r.codeRanges).toEqual([{ path: "lib.rs", startLine: 10, endLine: 20 }]);
  });
});

describe("composeReferenceFolders / stripReferenceFolders", () => {
  const header = "参考目录（工作区外；需要内容时用工具直接读这些路径）：";

  it("appends a tagged block with the header and one line per folder", () => {
    const out = composeReferenceFolders("1111", header, ["/a/b"]);
    expect(out).toContain("1111");
    expect(out).toContain(header);
    expect(out).toContain("- /a/b");
    expect(out).toContain("<laji-reference-folders>");
  });

  it("returns the body untouched when there is no folder", () => {
    expect(composeReferenceFolders("1111", header, [])).toBe("1111");
  });

  it("strips the block back out so bubbles don't show the header", () => {
    const prompt = composeReferenceFolders("line one\nline two", header, ["/a/b", "/c d"]);
    expect(stripReferenceFolders(prompt)).toBe("line one\nline two");
  });

  it("keeps text that follows the block", () => {
    const prompt = `${composeReferenceFolders("go", header, ["/a"])}\n\ntail`;
    expect(stripReferenceFolders(prompt)).toBe("go\n\ntail");
  });

  it("parses the block back into body + folder list (bubble chips)", () => {
    const prompt = `${composeReferenceFolders("这个文件夹里有什么", header, ["/Users/x/appdata", "/b/c d"])}\n\ntail`;
    const parsed = parseReferenceFolders(prompt);
    expect(parsed.dirs).toEqual(["/Users/x/appdata", "/b/c d"]);
    expect(parsed.body).toBe("这个文件夹里有什么\n\ntail");
  });

  it("reports no folders when the tag is absent", () => {
    expect(parseReferenceFolders("plain prompt")).toEqual({ body: "plain prompt", dirs: [] });
  });

  it("marks each folder with its read/write mode", () => {
    const scopes = [
      { path: "/a/b", mode: "read" as const },
      { path: "/c d", mode: "write" as const },
    ];
    const out = composeReferenceFolders("go", header, ["/a/b", "/c d"], scopes);
    expect(out).toContain("- /a/b（只读）");
    expect(out).toContain("- /c d（读写）");
  });

  it("keeps the mode annotation out of the parsed folder list", () => {
    const scopes = [
      { path: "/a/b", mode: "read" as const },
      { path: "/c d", mode: "write" as const },
    ];
    const out = composeReferenceFolders("go", header, ["/a/b", "/c d"], scopes);
    expect(parseReferenceFolders(out).dirs).toEqual(["/a/b", "/c d"]);
  });

  it("carries the read/write mode out to the bubble popover", () => {
    const scopes = [
      { path: "/a/b", mode: "read" as const },
      { path: "/c d", mode: "write" as const },
    ];
    const out = composeReferenceFolders("go", header, ["/a/b", "/c d", "/no/mode"], scopes);
    expect(parseReferenceFolderEntries(out).entries).toEqual([
      { path: "/a/b", mode: "read" },
      { path: "/c d", mode: "write" },
      { path: "/no/mode" },
    ]);
  });

  it("leaves the mode undefined for bare prompts and old blocks", () => {
    expect(parseReferenceFolderEntries("plain prompt")).toEqual({ body: "plain prompt", entries: [] });
    const legacy = "go\n\n<laji-reference-folders>\n可读目录\n- /a/b\n</laji-reference-folders>";
    expect(parseReferenceFolderEntries(legacy).entries).toEqual([{ path: "/a/b" }]);
  });

  it("leaves folders without a known mode unmarked", () => {
    const out = composeReferenceFolders("go", header, ["/a/b"], []);
    expect(out).toContain("- /a/b\n");
    expect(out).not.toContain("只读");
  });

  it("is a no-op when the tag is absent", () => {
    expect(stripReferenceFolders("plain prompt")).toBe("plain prompt");
  });

  it("splits body from the raw block so an editor can show the body alone", () => {
    const prompt = composeReferenceFolders("qqqq", header, ["/Users/x/mens0"], [
      { path: "/Users/x/mens0", mode: "write" },
    ]);
    const { body, block } = splitReferenceFolderBlock(prompt);
    expect(body).toBe("qqqq");
    expect(block.startsWith("<laji-reference-folders>")).toBe(true);
    expect(block).toContain("- /Users/x/mens0（读写）");
    expect(`${body}\n\n${block}`).toBe(prompt);
  });

  it("splits an empty block when the tag is absent", () => {
    expect(splitReferenceFolderBlock("plain prompt")).toEqual({
      body: "plain prompt",
      block: "",
    });
  });

  it("keeps text after the block in the body", () => {
    const prompt = `${composeReferenceFolders("go", header, ["/a"])}\n\ntail`;
    expect(splitReferenceFolderBlock(prompt).body).toBe("go\n\ntail");
  });
});

describe("composer attachment helpers", () => {  it("extractMentionPaths lists @ paths without mutating send semantics", () => {
    expect(extractMentionPaths("see @src/a.rs and @img.png")).toEqual(["src/a.rs", "img.png"]);
  });

  it("stripMentions removes attachment tokens from composer body", () => {
    expect(stripMentions("hello @.laji/paste/x.png world")).toBe("hello  world");
  });

  it("stripAttachmentMentions drops only the paths already shown as chips", () => {
    expect(stripAttachmentMentions("看看 @.laji/paste/msg-2", [".laji/paste/msg-2"])).toBe("看看");
    expect(stripAttachmentMentions("看看 @src/a.ts", [".laji/paste/msg-2"])).toBe("看看 @src/a.ts");
    expect(stripAttachmentMentions("@.laji/paste/msg-2", [".laji/paste/msg-2"])).toBe("");
  });

  it("stripAttachmentMentions also drops the already-parsed bare path lines", () => {
    // `run.prompt` 经过 parsePrompt 后 `@` 已不在，历史气泡里剩下的就是裸路径。
    expect(stripAttachmentMentions("1\n\n.laji/paste/msg-4", [".laji/paste/msg-4"])).toBe("1");
    expect(
      stripAttachmentMentions("看看\n\n.laji/paste/a.txt .laji/paste/b.txt", [
        ".laji/paste/a.txt",
        ".laji/paste/b.txt",
      ]),
    ).toBe("看看");
    expect(stripAttachmentMentions("1\n\n.laji/paste/other", [".laji/paste/msg-4"])).toBe(
      "1\n\n.laji/paste/other",
    );
  });

  it("composePrompt merges body and non-image attachment chips for CreateRun", () => {
    expect(composePrompt("explain this", [".laji/paste/x.png"])).toBe("explain this");
    expect(composePrompt("explain this", ["src/a.ts"])).toBe("explain this\n\n@src/a.ts");
    expect(composePrompt("", ["a.ts"])).toBe("@a.ts");
    expect(composePrompt("", ["img.png"])).toBe("");
  });

  it("partitionAttachmentPaths routes images to media", () => {
    expect(partitionAttachmentPaths(["a.ts", "x.png", "x.png"])).toEqual({
      mediaPaths: ["x.png"],
      explicitPaths: ["a.ts"],
    });
  });

  it("buildContextHintsPathsForWire keeps skills and splits images", () => {
    expect(buildContextHintsPathsForWire(["skill:foo", "src/a.ts", "pic.png"], ["paste/y.png"])).toEqual({
      explicit_paths: ["skill:foo", "src/a.ts"],
      media: [
        { path: "pic.png", placement: "inline", mime_type: "", source: "user" },
        { path: "paste/y.png", placement: "inline", mime_type: "", source: "user" },
      ],
    });
  });

  it("mergeRunDisplayAttachmentPaths unions wire + media for timeline previews", () => {
    expect(mergeRunDisplayAttachmentPaths(["src/a.ts"], ["paste/x.png", "src/a.ts"])).toEqual(["src/a.ts", "paste/x.png"]);
  });
});

describe("toSelectionHint (ContextHints.selections)", () => {
  it("maps the editor selection onto the proto shape with 1-based inclusive lines", () => {
    expect(toSelectionHint("src/a.ts", { startLine: 3, endLine: 5, text: "let x = 1;" })).toEqual({
      path: "src/a.ts",
      start_line: 3,
      end_line: 5,
      text: "let x = 1;",
    });
  });

  it("drops the text (daemon reads the range from disk) when it exceeds the wire cap", () => {
    const hint = toSelectionHint("a.txt", { startLine: 1, endLine: 999, text: "y".repeat(SELECTION_MAX_CHARS + 1) });
    expect(hint.text).toBe("");
    expect(hint.start_line).toBe(1);
    expect(hint.end_line).toBe(999);
    expect(toSelectionHint("a.txt", { startLine: 1, endLine: 1, text: "y".repeat(SELECTION_MAX_CHARS) }).text.length).toBe(SELECTION_MAX_CHARS);
  });
});

describe("insertMention", () => {
  it("replaces the typed @ trigger and pads with spaces", () => {
    expect(insertMention("fix @", 5, "src/a.ts")).toEqual({ text: "fix @src/a.ts ", cursor: 14 });
    expect(insertMention("fix", 3, "src/a.ts")).toEqual({ text: "fix @src/a.ts ", cursor: 14 });
    expect(insertMention("", 0, "README.md")).toEqual({ text: "@README.md ", cursor: 11 });
  });

  it("inserts mid-text without doubling whitespace and clamps the cursor", () => {
    const r = insertMention("look at  then run", 8, "a.ts");
    expect(r.text).toBe("look at @a.ts then run");
    expect(r.cursor).toBe(13);
    expect(insertMention("abc", 99, "x").text).toBe("abc @x ");
    expect(parsePrompt(r.text).explicitPaths).toEqual(["a.ts"]);
  });
});

describe("mentionAtCursor (inline picker)", () => {
  it("detects @ at start and after whitespace", () => {
    expect(mentionAtCursor("@src", 4)).toEqual({ start: 0, query: "src", end: 4 });
    expect(mentionAtCursor("see @foo", 8)).toEqual({ start: 4, query: "foo", end: 8 });
    expect(mentionAtCursor("see @", 5)).toEqual({ start: 4, query: "", end: 5 });
  });

  it("returns null mid-word, in emails, or outside cursor", () => {
    expect(mentionAtCursor("a@b", 3)).toBeNull();
    expect(mentionAtCursor("bob@example.com", 15)).toBeNull();
    expect(mentionAtCursor("@src/a.ts fix", 11)).toBeNull();
  });
});

describe("skill wire paths", () => {
  it("round-trips skill names", () => {
    expect(skillWirePaths(["brainstorming", "mcp-builder"])).toEqual(["skill:brainstorming", "skill:mcp-builder"]);
    expect(parseSkillWirePath("skill:brainstorming")).toBe("brainstorming");
    expect(parseSkillWirePath("src/a.ts")).toBeNull();
  });

  it("partitions display paths without treating skills as file chips", () => {
    const r = partitionExplicitPathsForDisplay([
      "skill:brainstorming",
      "src/lib.rs",
      "skill:mcp-builder",
      "sym:Foo",
      "range:src/a.rs#1-10",
    ]);
    expect(r.skillNames).toEqual(["brainstorming", "mcp-builder"]);
    expect(r.filePaths).toEqual(["src/lib.rs"]);
  });
});
