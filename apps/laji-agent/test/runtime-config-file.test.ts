import { describe, expect, it } from "vitest";

import { patchRuntimeBudget, patchTomlTable } from "../src/shared/runtime-config";

describe("patchTomlTable", () => {
  it("creates the table in an empty file", () => {
    const out = patchTomlTable("", "context", { compact_pressure_ratio: 0.6 });
    expect(out).toBe("[context]\ncompact_pressure_ratio = 0.6\n");
  });

  it("appends the table without touching other content", () => {
    const src = ["[runtime]", "subagent_max_turns = 15", ""].join("\n");
    const out = patchTomlTable(src, "context", { read_page_max_chars: 32000 });
    expect(out).toContain("[runtime]\nsubagent_max_turns = 15");
    expect(out).toContain("[context]\nread_page_max_chars = 32000\n");
  });

  it("updates only the wanted keys and preserves other keys in the table", () => {
    const src = ["[context]", "compact_at_tokens = 6000", "compact_keep_recent_turns = 4", "", "[runtime]", "subagent_max_turns = 15"].join("\n");
    const out = patchTomlTable(src, "context", { compact_keep_recent_turns: 6 });
    expect(out).toContain("compact_at_tokens = 6000");
    expect(out).toContain("compact_keep_recent_turns = 6");
    expect(out).toContain("[runtime]\nsubagent_max_turns = 15");
    expect(out).not.toContain("compact_keep_recent_turns = 4");
  });

  it("stops at the next table header when appending missing keys", () => {
    const src = ["[context]", "total_tokens = 100", "", "[runtime]", "subagent_max_turns = 15"].join("\n");
    const out = patchTomlTable(src, "context", { total_tokens: 200, read_page_max_chars: 1000 });
    const ctxBlock = out.slice(out.indexOf("[context]"), out.indexOf("[runtime]"));
    expect(ctxBlock).toContain("total_tokens = 200");
    expect(ctxBlock).toContain("read_page_max_chars = 1000");
    expect(out.indexOf("read_page_max_chars")).toBeLessThan(out.indexOf("[runtime]"));
  });

  it("keeps CRLF line endings", () => {
    const src = "[context]\r\nread_page_max_chars = 1\r\n";
    const out = patchTomlTable(src, "context", { read_page_max_chars: 2 });
    expect(out).toContain("\r\n");
    expect(out).toContain("read_page_max_chars = 2");
  });
});
describe("patchRuntimeBudget", () => {
  const full = { turns: 30, toolCalls: 400, wallSeconds: 900, outputTokens: 8192, depth: 2, detachedPerParent: 4 };

  it("still upserts [runtime] via the generic helper", () => {
    const out = patchRuntimeBudget("", full);
    expect(out).toBe(
      "[runtime]\nsubagent_max_turns = 30\nsubagent_max_tool_calls = 400\nsubagent_max_wall_seconds = 900\nsubagent_max_output_tokens = 8192\nmax_subagent_depth = 2\nmax_detached_subagents_per_parent = 4\n",
    );
  });

  it("updates every budget key in place inside an existing [runtime] table", () => {
    const src = [
      "[runtime]",
      "subagent_max_turns = 15",
      "subagent_max_tool_calls = 120",
      "subagent_max_wall_seconds = 300",
      "subagent_max_output_tokens = 8192",
      "max_subagent_depth = 2",
      "max_detached_subagents_per_parent = 4",
      "",
      "[context]",
      "compact_keep_recent_turns = 4",
      "",
    ].join("\n");
    const out = patchRuntimeBudget(src, { ...full, turns: 1, toolCalls: 2, wallSeconds: 3, outputTokens: 4, depth: 5, detachedPerParent: 6 });
    expect(out).toContain(
      "[runtime]\nsubagent_max_turns = 1\nsubagent_max_tool_calls = 2\nsubagent_max_wall_seconds = 3\nsubagent_max_output_tokens = 4\nmax_subagent_depth = 5\nmax_detached_subagents_per_parent = 6",
    );
    expect(out).toContain("[context]\ncompact_keep_recent_turns = 4");
    expect(out).not.toContain("subagent_max_tool_calls = 120");
    expect(out).not.toContain("subagent_max_wall_seconds = 300");
    expect(out).not.toContain("subagent_max_output_tokens = 8192");
    expect(out).not.toContain("max_subagent_depth = 2");
    expect(out).not.toContain("max_detached_subagents_per_parent = 4");
  });
});
