import { describe, expect, it } from "vitest";

import { mcpToolParts } from "@laji/client-core/shared/args";
import {
  mcpToolDisplayDescription,
  mcpToolLocalName,
  mcpToolsForServer,
  schemaProperties,
  schemaRejectsExtraProps,
} from "../src/shared/mcp-tools";
import { exploreReadPathForLine, exploreStepKindRow, skillExploreName } from "@laji/ui/stream-tool-labels";
import type { StreamLineData } from "@laji/ui/activity-stream-group";

describe("mcpToolsForServer", () => {
  it("filters by mcp server prefix", () => {
    const tools = [
      { name: "mcp:fs:read", description: "", kind: "TOOL_KIND_READ_ONLY" as const },
      { name: "mcp:github:search", description: "", kind: "TOOL_KIND_EXECUTE" as const },
      { name: "builtin:grep", description: "", kind: "TOOL_KIND_READ_ONLY" as const },
    ];
    expect(mcpToolsForServer(tools, "fs").map((t) => t.name)).toEqual(["mcp:fs:read"]);
    expect(mcpToolLocalName("mcp:fs:read", "fs")).toBe("read");
  });
});

describe("mcpToolParts", () => {
  it("splits mcp server and tool", () => {
    expect(mcpToolParts("mcp:my-mcp-server1:common-search")).toEqual({
      server: "my-mcp-server1",
      tool: "common-search",
    });
  });
});

describe("exploreStepKindRow mcp", () => {
  const t = (key: string) =>
    (
      ({
        "stream.exploreMcpUsed": "已调用 MCP 工具",
        "stream.exploreMcpUsing": "调用 MCP 工具",
        "stream.exploreGreppedVerb": "搜索",
        "stream.exploreGreppingVerb": "正在搜索",
        "stream.exploreGlobVerb": "搜索文件",
        "stream.exploreGlobbingVerb": "正在搜索文件",
      }) as Record<string, string>
    )[key] ?? key;

  it("formats mcp row without json detail", () => {
    const line: StreamLineData = {
      key: "k1",
      kind: "tool-plain",
      label: "common-search",
      detail: '{"PageIndex":1}',
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "mcp:my-mcp-server1:common-search",
        argumentsJson: '{"PageIndex":1}',
        output: "{}",
        outputBytes: 2,
        state: "ok",
        startedAtMs: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepKindRow(line, t)).toEqual({
      kind: "mcp",
      verb: "已调用 MCP 工具",
      name: "common-search",
      meta: "my-mcp-server1",
    });
  });

  it("uses localized grep/glob verbs instead of the tool short name", () => {
    const grep: StreamLineData = {
      key: "g1",
      kind: "tool-plain",
      label: "grep",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "t2",
        callId: "c2",
        toolName: "builtin:grep",
        argumentsJson: '{"pattern":"TODO"}',
        output: "",
        outputBytes: 0,
        state: "ok",
        startedAtMs: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepKindRow(grep, t)).toEqual({
      kind: "tool",
      verb: "搜索",
      name: "TODO",
    });

    const glob: StreamLineData = {
      ...grep,
      key: "g2",
      label: "glob",
      tool: {
        ...grep.tool,
        id: "t3",
        callId: "c3",
        toolName: "builtin:glob",
        argumentsJson: '{"pattern":"**/*.md"}',
      },
    };
    expect(exploreStepKindRow(glob, t)).toEqual({
      kind: "tool",
      verb: "搜索文件",
      name: "**/*.md",
    });
  });
});

describe("exploreReadPathForLine", () => {
  function readLine(args: string, detail?: string, path?: string): Extract<StreamLineData, { kind: "tool-running" }> {
    return {
      key: "r1",
      kind: "tool-running",
      label: "Read",
      detail,
      path,
      tool: {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "builtin:read_file",
        argumentsJson: args,
        output: "",
        outputBytes: 0,
        state: "running",
        startedAtMs: 0,
        durationMs: 0,
      },
    };
  }

  it("keeps mcp.json from args while the read is still running", () => {
    const line = readLine('{"path":"tmp/mcp.json","offset":1,"limit":53}');
    expect(exploreReadPathForLine(line)).toBe("tmp/mcp.json");
    expect(exploreStepKindRow(line, (k) => k)).toMatchObject({
      name: "mcp.json",
      meta: "L1-53",
    });
  });

  it("shows the skill pack name while SKILL.md is still running", () => {
    const line = readLine(
      '{"path":"/proj/.cursor/skills/recloud-odata-retrieve-filterter/SKILL.md"}',
      undefined,
      "/proj/.cursor/skills/recloud-odata-retrieve-filterter/SKILL.md",
    );
    expect(skillExploreName(line.path!)).toBe("recloud-odata-retrieve-filterter");
    expect(exploreStepKindRow(line, (k) => ({ "stream.exploreSkillUsing": "正在使用技能" } as Record<string, string>)[k] ?? k)).toMatchObject({
      kind: "skill",
      name: "recloud-odata-retrieve-filterter",
    });
  });

  it("does not treat summarizeArgs fallback '.' as a filename", () => {
    const line = readLine('{"offset":1,"limit":53}', ".");
    expect(exploreReadPathForLine(line)).toBeUndefined();
    expect(exploreStepKindRow(line, (k) => k)).toMatchObject({
      name: "",
      meta: "L1-53",
    });
  });
});

describe("mcpToolDisplayDescription", () => {
  it("returns empty when description equals local tool name", () => {
    expect(mcpToolDisplayDescription("test444", "test444")).toBe("");
  });

  it("strips legacy MCP prefix", () => {
    expect(mcpToolDisplayDescription("[MCP my-server] do thing", "tool")).toBe("do thing");
  });
});

describe("schemaProperties", () => {
  it("parses object properties and required flags", () => {
    const json = JSON.stringify({
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Record id" },
        limit: { type: "integer" },
      },
    });
    expect(schemaProperties(json)).toEqual([
      { name: "id", type: "string", description: "Record id", required: true },
      { name: "limit", type: "integer", description: undefined, required: false },
    ]);
  });

  it("keeps nullable anyOf properties instead of dumping raw json", () => {
    // .NET / OpenAPI 生成的 MCP schema 典型形态：外层 anyOf[object, null]。
    const json = JSON.stringify({
      anyOf: [
        { type: "object", required: ["name"], properties: { name: { type: "string" } } },
        { type: "null" },
      ],
    });
    expect(schemaProperties(json)).toEqual([{ name: "name", type: "string", required: true }]);
  });

  it("collapses property-level union to the concrete type", () => {
    const json = JSON.stringify({
      type: "object",
      properties: { note: { anyOf: [{ type: "string" }, { type: "null" }] } },
    });
    expect(schemaProperties(json)[0]).toEqual({ name: "note", type: "string", required: false });
  });

  it("exposes enum values, defaults and constraints", () => {
    const json = JSON.stringify({
      type: "object",
      properties: {
        channel: { type: "integer", enum: [1, 2, 3], default: 1 },
        day: { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        count: { type: "integer", minimum: 1, maximum: 50 },
      },
    });
    const [channel, count, day] = schemaProperties(json);
    expect(channel!.enumValues).toEqual(["1", "2", "3"]);
    expect(channel!.defaultValue).toBe("1");
    expect(day!.constraints).toEqual(["format: date", "pattern: ^\\d{4}-\\d{2}-\\d{2}$"]);
    expect(count!.constraints).toEqual(["minimum: 1", "maximum: 50"]);
  });

  it("expands nested objects and array item types", () => {
    const json = JSON.stringify({
      type: "object",
      properties: {
        account: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" }, label: { type: "string", enum: ["a", "b"] } },
        },
        tags: { type: "array", items: { type: "object", properties: { key: { type: "string" } } } },
      },
    });
    const [account, tags] = schemaProperties(json);
    expect(account!.children).toEqual([
      { name: "id", type: "string", required: true },
      { name: "label", type: "string", required: false, enumValues: ["a", "b"] },
    ]);
    expect(tags!.itemType).toBe("object");
    expect(tags!.children).toEqual([{ name: "key", type: "string", required: false }]);
  });

  it("reports strict root additionalProperties", () => {
    const strict = JSON.stringify({ type: "object", additionalProperties: false, properties: { a: { type: "string" } } });
    expect(schemaRejectsExtraProps(strict)).toBe(true);
    expect(schemaRejectsExtraProps(JSON.stringify({ type: "object", properties: { a: { type: "string" } } }))).toBe(false);
    expect(
      schemaRejectsExtraProps(
        JSON.stringify({ inputSchema: { type: "object", additionalProperties: false, properties: { a: {} } } }),
      ),
    ).toBe(true);
  });
});
