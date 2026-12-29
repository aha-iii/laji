import { describe, expect, it } from "vitest";

import { decodeDesktopEvent, decodeInvokeRequest, isInvokeMethod } from "../src/shared/desktop-messages";
import type { DesktopEvent, InvokeRequest } from "../src/shared/desktop-messages";
import { DEFAULT_SETTINGS } from "../src/shared/settings";

const MCP_FORM = { name: "fs", command: "mcp-fs", args: [], env: {}, headers: {}, kind: "read_only" as const, trust_annotations: false, disabled_tools: [], timeout_ms: 0, transport: "stdio" as const, url: "" };

describe("decodeInvokeRequest", () => {
  it("accepts every declared method with a valid payload", () => {
    const samples: InvokeRequest[] = [
      { method: "app:info", params: {} },
      { method: "workspace:state", params: {} },
      { method: "workspace:pick", params: {} },
      { method: "workspace:open", params: { path: "/w" } },
      { method: "workspace:remove", params: { path: "/w" } },
      { method: "workspace:reorder", params: { paths: ["/w/b", "/w/a"] } },
      { method: "runs:list", params: {} },
      { method: "runs:dismiss", params: { workspaceRoot: "/w", sessionRootRunId: "run-1" } },
      { method: "runs:open", params: { runId: "run-1", workspaceRoot: "/w" } },
      { method: "files:search", params: { query: "app", limit: 20 } },
      { method: "files:tree", params: { dir: "src" } },
      { method: "files:read", params: { path: "src/a.ts" } },
      { method: "files:readBlob", params: { path: "img.png" } },
      { method: "files:savePaste", params: { items: [{ name: "a.png", mimeType: "image/png", dataBase64: "AAAA", sourcePath: "" }] } },
      { method: "settings:get", params: {} },
      { method: "secrets:setApiKey", params: { apiKey: "sk-x" } },
      { method: "daemon:restart", params: {} },
      { method: "terminal:profiles", params: {} },
      { method: "terminal:create", params: { cols: 80, rows: 24 } },
      { method: "terminal:create", params: { cols: 80, rows: 24, profileId: "powershell" } },
      { method: "terminal:write", params: { id: "t1", data: "ls\n" } },
      { method: "terminal:resize", params: { id: "t1", cols: 100, rows: 30 } },
      { method: "terminal:kill", params: { id: "t1" } },
      { method: "session:setMode", params: { mode: "plan" } },
      { method: "editor:context", params: { editor: { path: null, languageId: "", selection: null } } },
      { method: "complete:request", params: { path: "src/a.ts", line: 10, column: 4, prefix: "const ", suffix: ";" } },
      { method: "shell:openExternal", params: { url: "https://example.com/docs" } },
      { method: "model:probe", params: { request: { provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k", modelId: "claude" } } },
      { method: "usage:report", params: { query: { groupBy: "day", workspaceRoot: "", sinceMs: 0, untilMs: 0 } } },
      { method: "mcp:list", params: {} },
      { method: "mcp:reload", params: { name: "fs" } },
      { method: "mcp:logout", params: { name: "fs" } },
      { method: "mcp:config", params: {} },
      { method: "mcp:addServer", params: { form: MCP_FORM } },
      { method: "mcp:removeServer", params: { name: "fs" } },
      { method: "mcp:customList", params: {} },
      { method: "mcp:customSave", params: { text: '{"fs":{"command":"mcp-fs"}}' } },
      { method: "mcp:customDelete", params: { name: "fs" } },
      { method: "mcp:setDisabledTools", params: { name: "fs", disabledTools: ["common-search"] } },
      { method: "shell:openPath", params: { path: "C:\\cfg\\config.toml" } },
      { method: "skills:list", params: {} },
      { method: "skills:market", params: {} },
      { method: "skills:market", params: { refresh: true } },
      { method: "skills:market", params: { refresh: false } },
      { method: "memory:show", params: {} },
      { method: "memory:show", params: { workspace: "/w", excludeSessionRoot: "run-1" } },
      { method: "memory:open", params: { path: "memory/project.md" } },
      { method: "userRules:show", params: {} },
      { method: "userRules:show", params: { workspace: "/w" } },
      { method: "userRules:open", params: { path: "USER_RULES.md" } },
      { method: "inspector:modelInteractions", params: { sessionRootRunId: "run-root" } },
      { method: "inspector:modelInteractions", params: { sessionRootRunId: "run-root", runId: "run-child" } },
      { method: "ui:ready", params: {} },
    ];
    for (const s of samples) {
      expect(decodeInvokeRequest(JSON.parse(JSON.stringify(s)))).toEqual(s);
    }
    expect(decodeInvokeRequest({ method: "files:savePaste", params: { items: [] } })).toBeNull();
  });

  it("rejects unknown methods, prototype keys, wrong types and missing fields", () => {
    expect(decodeInvokeRequest(null)).toBeNull();
    expect(decodeInvokeRequest("files:read")).toBeNull();
    expect(decodeInvokeRequest({ method: "files:read" })).toBeNull();
    expect(decodeInvokeRequest({ method: "files:read", params: { path: 42 } })).toBeNull();
    expect(decodeInvokeRequest({ method: "files:read", params: [] })).toBeNull();
    expect(decodeInvokeRequest({ method: "nope", params: {} })).toBeNull();
    expect(decodeInvokeRequest({ method: "constructor", params: {} })).toBeNull();
    expect(decodeInvokeRequest({ method: "__proto__", params: {} })).toBeNull();
    expect(decodeInvokeRequest({ method: "files:search", params: { query: "a", limit: Number.NaN } })).toBeNull();
    expect(decodeInvokeRequest({ method: "terminal:create", params: { cols: "80", rows: 24 } })).toBeNull();
    expect(decodeInvokeRequest({ method: "skills:market", params: { refresh: "true" } })).toBeNull();
    expect(decodeInvokeRequest({ method: "skills:market", params: { refresh: 1 } })).toBeNull();
  });

  it("validates enum-like and URL fields beyond their base type", () => {
    expect(decodeInvokeRequest({ method: "session:setMode", params: { mode: "yolo" } })).toBeNull();
    expect(decodeInvokeRequest({ method: "shell:openExternal", params: { url: "file:///etc/passwd" } })).toBeNull();
    expect(decodeInvokeRequest({ method: "shell:openExternal", params: { url: "javascript:alert(1)" } })).toBeNull();
  });

  it("checks nested payloads field by field", () => {
    expect(decodeInvokeRequest({ method: "model:probe", params: { request: { provider: "other", baseUrl: "", apiKey: "", modelId: "" } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "model:probe", params: { request: { provider: "anthropic", baseUrl: "", apiKey: 1, modelId: "" } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "usage:report", params: { query: { groupBy: "week", workspaceRoot: "", sinceMs: 0, untilMs: 0 } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "usage:report", params: { query: { groupBy: "day", workspaceRoot: "", sinceMs: "0", untilMs: 0 } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "mcp:addServer", params: { form: { ...MCP_FORM, kind: "root" } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "mcp:addServer", params: { form: { ...MCP_FORM, args: ["ok", 3] } } })).toBeNull();
    expect(decodeInvokeRequest({ method: "mcp:addServer", params: { form: { ...MCP_FORM, env: { A: 1 } } } })).toBeNull();
  });

  it("reports which strings are methods", () => {
    expect(isInvokeMethod("app:info")).toBe(true);
    expect(isInvokeMethod("toString")).toBe(false);
    expect(isInvokeMethod(7)).toBe(false);
  });
});

describe("decodeDesktopEvent", () => {
  it("round-trips known event types and rejects the rest", () => {
    const samples: DesktopEvent[] = [
      { type: "settings", settings: DEFAULT_SETTINGS },
      { type: "terminal:data", id: "t1", data: "$ " },
      { type: "terminal:exit", id: "t1", exitCode: 0 },
      { type: "openFile", path: "src/a.ts" },
      { type: "openDiff", title: "write_file: a", path: "a", original: "x", modified: "y" },
      { type: "updater", status: { state: "none" } },
      { type: "systemTheme", dark: true },
      { type: "command", command: "palette" },
    ];
    for (const s of samples) {
      expect(decodeDesktopEvent(JSON.parse(JSON.stringify(s)))).toEqual(s);
    }
    expect(decodeDesktopEvent({ type: "nope" })).toBeNull();
    expect(decodeDesktopEvent(null)).toBeNull();
    expect(decodeDesktopEvent({ type: "hasOwnProperty" })).toBeNull();
  });
});
