import { describe, expect, it } from "vitest";

import {
  displayWebUrl,
  isToolResultsArtifactPath,
  normalizeWireToolName,
  summarizeArgs,
  mcpToolParts,
  timelineToolLabel,
  toolCategory,
  toolDisplayLabel,
  toolLabelKey,
  toolShortName,
  toolTargetPath,
  listWriteToolPaths,
  truncate,
} from "../src/shared/args";

describe("summarizeArgs", () => {
  it("shows the command for shell and the path for file tools", () => {
    expect(summarizeArgs("builtin:run_terminal", '{"command":"cargo test"}')).toBe("cargo test");
    expect(summarizeArgs("builtin:apply_patch", '{"path":"a.rs","hunks":[{"old":"x","new":"y"}]}')).toBe("a.rs (1 hunk)");
    expect(summarizeArgs("builtin:apply_patch", '{"path":"a.rs","hunks":[{},{}]}')).toBe("a.rs (2 hunks)");
    expect(summarizeArgs("builtin:list_dir", "{}")).toBe(".");
  });

  it("shows pattern/glob/path for search tools and compact JSON otherwise", () => {
    expect(summarizeArgs("builtin:grep", '{"pattern":"TODO","glob":"*.rs","path":"src"}')).toBe("TODO  glob=*.rs  in src");
    expect(summarizeArgs("builtin:web_search", '{"query":"北京天气"}')).toBe("北京天气");
    expect(summarizeArgs("builtin:web_fetch", '{"url":"https://www.tianqi.com/beijing/today/"}')).toBe("www.tianqi.com/beijing/today/");
    expect(summarizeArgs("mcp:fs:read", '{"a":1}')).toBe('{"a":1}');
  });

  it("shortens URLs for stream labels", () => {
    expect(displayWebUrl("https://example.com/path/to/page")).toBe("example.com/path/to/page");
    expect(displayWebUrl("not-a-url")).toBe("not-a-url");
  });

  it("falls back to the raw (truncated) string for invalid JSON", () => {
    expect(summarizeArgs("builtin:run_terminal", "not json")).toBe("not json");
    expect(truncate("x".repeat(200), 10)).toBe("x".repeat(10) + "…");
    expect(truncate("a\nb", 10)).toBe("a b");
  });

  // 取回工具曾完全没登记 → 行上只剩裸 JSON（`{}`）。这里锁住「取回哪一次调用」必须显示。
  it("shows which call a recall-gate tool reads, never raw JSON", () => {
    expect(summarizeArgs("builtin:read_cleared_result", '{"call_id":"c1"}')).toBe("c1");
    expect(summarizeArgs("builtin:read_cleared_result", "{}")).toBe("");
  });
});

describe("tool helpers", () => {
  it("strips the builtin prefix and categorises tools", () => {
    expect(toolShortName("builtin:read_file")).toBe("read_file");
    expect(toolShortName("builtin__grep")).toBe("grep");
    expect(normalizeWireToolName("builtin__repomap")).toBe("builtin:repomap");
    expect(timelineToolLabel("builtin__repomap")).toBe("repomap");
    expect(toolShortName("mcp:fs:read")).toBe("mcp:fs:read");
    expect(timelineToolLabel("builtin:read_file")).toBe("read_file");
    expect(timelineToolLabel("mcp:recloud-mcp-entity-reads-salesone:read_resource")).toBe("read_resource");
    expect(timelineToolLabel("mcp:fs:read")).toBe("read");
    expect(toolCategory("builtin:run_terminal")).toBe("shell");
    expect(toolCategory("builtin:write_file")).toBe("write");
    expect(toolCategory("builtin:edit_files")).toBe("write");
    expect(toolCategory("edit_files")).toBe("write");
    expect(toolCategory("builtin:grep")).toBe("search");
    expect(toolCategory("builtin:web_search")).toBe("search");
    expect(toolCategory("builtin:web_fetch")).toBe("search");
    expect(toolCategory("builtin:read_lints")).toBe("read");
    expect(toolCategory("builtin:read_tool_artifact")).toBe("read");
    expect(toolCategory("mcp:fs:read")).toBe("mcp");
    // 取回工具读的是被清掉的工具输出，不是文件：保持 `other` 才能独立成行。
    // 归到 `read` 会被 groupFileExploreLines 折进「已探索 N 个文件」，语义就错了。
    expect(toolCategory("builtin:read_cleared_result")).toBe("other");
    expect(mcpToolParts("mcp:my-mcp-server1:common-search")).toEqual({
      server: "my-mcp-server1",
      tool: "common-search",
    });
  });

  it("extracts the target path only for file tools", () => {
    expect(toolTargetPath("builtin:write_file", '{"path":"src/a.ts"}')).toBe("src/a.ts");
    expect(toolTargetPath("read", '{"path":"src/a.ts"}')).toBe("src/a.ts");
    expect(toolTargetPath("read", '{"file_path":"src/b.ts"}')).toBe("src/b.ts");
    expect(toolTargetPath("read", '{"target_file":"src/c.ts"}')).toBe("src/c.ts");
    expect(toolTargetPath("builtin:read_lints", '{"path":"src/c.ts"}')).toBe("src/c.ts");
    expect(toolTargetPath("builtin:run_terminal", '{"command":"ls"}')).toBeUndefined();
    expect(
      toolTargetPath(
        "builtin:read_tool_artifact",
        '{"path":".laji/tool-results/sess/call.txt","offset":0}',
      ),
    ).toBe(".laji/tool-results/sess/call.txt");
  });

  it("detects Side spill artifact paths", () => {
    expect(isToolResultsArtifactPath(".laji/tool-results/s/call.txt")).toBe(true);
    expect(isToolResultsArtifactPath(".nerve/tool-results/s/call.txt")).toBe(true);
    expect(isToolResultsArtifactPath("README.md")).toBe(false);
  });

  it("lists write paths for edit_files ops", () => {
    const args = JSON.stringify({
      ops: [
        { op: "replace", path: "a.ts", hunks: [{ old: "x", new: "y" }] },
        { op: "create", path: "b.ts", content: "new" },
      ],
    });
    expect(listWriteToolPaths("builtin:edit_files", args)).toEqual(["a.ts", "b.ts"]);
    expect(toolTargetPath("builtin:edit_files", args)).toBe("a.ts");
  });

  it("maps Composer wire aliases to builtin categories", () => {
    expect(toolCategory("read")).toBe("read");
    expect(toolCategory("grep")).toBe("search");
    expect(toolCategory("shell")).toBe("shell");
  });
});

describe("toolLabelKey", () => {
  it("maps builtin and alias wire names to display-name keys", () => {
    expect(toolLabelKey("builtin:read_file")).toBe("toolName.read_file");
    expect(toolLabelKey("grep")).toBe("toolName.grep");
    expect(toolLabelKey("builtin:apply_patch")).toBe("toolName.apply_patch");
    expect(toolLabelKey("builtin:edit_files")).toBe("toolName.edit_files");
  });

  it("collapses every browser tool onto one key", () => {
    expect(toolLabelKey("builtin:browser_navigate")).toBe("toolName.browser");
    expect(toolLabelKey("builtin:browser_snapshot")).toBe("toolName.browser");
    expect(toolLabelKey("builtin:browser_click")).toBe("toolName.browser");
    expect(toolLabelKey("builtin:browser_type")).toBe("toolName.browser");
  });

  it("returns null for MCP tools and unknown builtins", () => {
    expect(toolLabelKey("mcp:my-server:common-search")).toBeNull();
    expect(toolLabelKey("builtin:update_todos")).toBeNull();
    expect(toolLabelKey("builtin:never_heard_of_it")).toBeNull();
  });

  it("labels the context recall-gate tool", () => {
    expect(toolLabelKey("builtin:read_cleared_result")).toBe("toolName.read_cleared_result");
  });
});

describe("toolDisplayLabel", () => {
  const fakeT = (key: string) => `t:${key}`;

  it("uses the i18n label when a translator is supplied", () => {
    expect(toolDisplayLabel("builtin:web_search", fakeT)).toBe("t:toolName.web_search");
  });

  it("falls back to the raw short name without a translator", () => {
    expect(toolDisplayLabel("builtin:web_search")).toBe("web_search");
    expect(toolDisplayLabel("mcp:my-server:common-search", fakeT)).toBe("common-search");
    expect(toolDisplayLabel("builtin:update_todos", fakeT)).toBe("update_todos");
  });
});
