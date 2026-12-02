import { describe, expect, it } from "vitest";

import { schemaParamPreview, schemaProperties } from "./mcp-tools";

describe("schemaProperties", () => {
  it("parses object properties", () => {
    const json = JSON.stringify({
      type: "object",
      properties: { entityName: { type: "string", description: "logic name" } },
      required: ["entityName"],
    });
    expect(schemaProperties(json)).toEqual([
      { name: "entityName", type: "string", description: "logic name", required: true },
    ]);
  });

  it("merges allOf branches", () => {
    const json = JSON.stringify({
      allOf: [
        { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
        { properties: { b: { type: "number" } } },
      ],
    });
    const props = schemaProperties(json);
    expect(props.map((p) => p.name).sort()).toEqual(["a", "b"]);
    expect(props.find((p) => p.name === "a")?.required).toBe(true);
  });

  it("preview truncates long lists", () => {
    const json = JSON.stringify({
      properties: { a: {}, b: {}, c: {}, d: {}, e: {} },
    });
    expect(schemaParamPreview(json, 3)).toBe("a, b, c +2");
  });
});
