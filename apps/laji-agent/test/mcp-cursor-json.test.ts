import { describe, expect, it } from "vitest";

import {
  cursorEntryToForm,
  formatSingleServerJson,
  formToCursorEntry,
  parseSingleServerJson,
  validateEnabledCursorEntry,
} from "../src/shared/mcp-cursor-json";

describe("mcp-cursor-json", () => {
  it("round-trips HTTP entry like Cursor mcp.json", () => {
    const text = formatSingleServerJson("recloud-mcp-entity-reads-aaaq", {
      url: "http://192.168.74.15:8888/t/saascrmplatformdev/mcp/entity-reads",
      disabled: true,
    });
    const { name, entry } = parseSingleServerJson(text);
    expect(name).toBe("recloud-mcp-entity-reads-aaaq");
    expect(entry.url).toContain("entity-reads");
    expect(entry.disabled).toBe(true);
    const form = cursorEntryToForm(name, entry);
    expect(form.transport).toBe("http");
    expect(form.url).toContain("entity-reads");
    expect(validateEnabledCursorEntry(name, { ...entry, disabled: false })).toBeNull();
  });

  it("round-trips stdio entry", () => {
    const entry = formToCursorEntry(
      cursorEntryToForm("github", {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
      }),
    );
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
  });

  it("rejects multi-key JSON", () => {
    expect(() => parseSingleServerJson('{"a":{},"b":{}}')).toThrow(/exactly one/);
  });
});
