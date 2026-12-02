import { describe, expect, it } from "vitest";

import { validateMcpHttpUrl } from "../src/shared/mcp-http-url";

describe("validateMcpHttpUrl", () => {
  it("allows loopback and common HTTP ports", () => {
    expect(validateMcpHttpUrl("http://127.0.0.1:8080/mcp")).toBeNull();
    expect(validateMcpHttpUrl("https://host.example/mcp")).toBeNull();
    expect(validateMcpHttpUrl("https://host:9443/mcp")).toBeNull();
  });

  it("blocks fetch bad ports such as IRC 6667", () => {
    expect(validateMcpHttpUrl("http://127.0.0.1:6667/mcp")).toBe("url");
    expect(validateMcpHttpUrl("http://example.com:25/x")).toBe("url");
  });
});
