import { describe, expect, it } from "vitest";

import {
  mcpArgsSummaryChips,
  parseMcpArgsView,
  parseMcpOutputView,
} from "../../../packages/laji-ui/src/mcp-explore-view";

describe("mcp-explore-view", () => {
  it("splits primary and default MCP args", () => {
    const args = JSON.stringify({
      isUserQuery: false,
      PageIndex: 1,
      PageSize: 10,
      paging: true,
      InlineCount: "true",
      useStandby: false,
    });
    const view = parseMcpArgsView(args);
    expect(view?.primary.map((r) => r.key)).toEqual(["PageIndex", "PageSize", "paging", "InlineCount"]);
    expect(view?.rest.some((r) => r.key === "isUserQuery")).toBe(true);
    expect(mcpArgsSummaryChips(view!)).toContain("PageIndex=1");
  });

  it("parses entity envelope into table view", () => {
    const output = JSON.stringify({
      success: true,
      result: {
        ErrorCode: 0,
        Data: {
          EntityName: "incident",
          TotalRecordCount: 42,
          Entities: [
            { $logicalname: "incident", incidentid: "a1", title: "Case A", statuscode: 1 },
            { $logicalname: "incident", incidentid: "a2", title: "Case B", statuscode: 2 },
          ],
        },
      },
    });
    const view = parseMcpOutputView(output);
    expect(view.kind).toBe("entities");
    if (view.kind === "entities") {
      expect(view.table.entityType).toBe("incident");
      expect(view.table.shown).toBe(2);
      expect(view.table.total).toBe(42);
      expect(view.table.columns).toContain("title");
      expect(view.table.rows[0]?.length).toBeGreaterThan(0);
    }
  });

  it("parses error envelope", () => {
    const view = parseMcpOutputView(JSON.stringify({ success: false, message: "denied" }));
    expect(view).toEqual({ kind: "error", message: "denied" });
  });
});
