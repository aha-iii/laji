import { describe, expect, it } from "vitest";

import { mcpToolLocalName, mcpToolsForServer, schemaProperties } from "../src/shared/mcp-tools";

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
});
