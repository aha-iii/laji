import { describe, expect, it } from "vitest";

import { formatRunError } from "../../../packages/laji-ui/src/run-error-format";

describe("formatRunError", () => {
  it("maps missing API key to settings action", () => {
    const view = formatRunError("model_error", "model error: no API key: set LAJI_API_KEY or OPENAI_API_KEY");
    expect(view.titleKey).toBe("run.error.missingKey.title");
    expect(view.action).toBe("settings");
  });

  it("maps retired models to settings action", () => {
    const view = formatRunError("model_error", "model llama-3.3-70b-versatile has been decommissioned");
    expect(view.titleKey).toBe("run.error.modelNotFound.title");
    expect(view.action).toBe("settings");
  });

  it("maps invalid MCP tool schema without model settings action", () => {
    const view = formatRunError(
      "model_error",
      "model error: http 400: Failed to compile json schema for tool `mcp__recloud-mcp-entity-reads-salesone__search`",
    );
    expect(view.titleKey).toBe("run.error.toolSchema.title");
    expect(view.action).toBeUndefined();
  });

  it("maps oversized stream payloads", () => {
    const view = formatRunError(
      "stream_error",
      "limit reached (budget, rate limit or quota): Received message larger than max (54526020 vs 33554432)",
    );
    expect(view.titleKey).toBe("run.error.streamTooLarge.title");
    expect(view.bodyKey).toBe("run.error.streamTooLarge.body");
  });

  it("falls back to generic title", () => {
    const view = formatRunError("internal", "something unexpected");
    expect(view.titleKey).toBe("run.error.generic.title");
    expect(view.detail).toContain("unexpected");
  });

  it("keeps model_error message in detail for display", () => {
    const view = formatRunError("model_error", "provider error mid-stream: Network request failed");
    expect(view.titleKey).toBe("run.error.network.title");
    expect(view.detail).toContain("Network request failed");
  });

  it("maps no_tools to restart guidance", () => {
    const view = formatRunError("no_tools", "no_tools: model returned text only");
    expect(view.titleKey).toBe("run.error.noTools.title");
    expect(view.action).toBe("reconnect");
  });
});
