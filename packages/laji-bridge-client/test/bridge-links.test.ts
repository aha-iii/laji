import { describe, expect, it } from "vitest";

import {
  agentDeepLinkFromArgv,
  buildAgentOpenUrl,
  parseAgentDeepLink,
} from "../src/agent-link";
import {
  buildEditorFileUrl,
  buildEditorOpenUrl,
  editorDeepLinkFromArgv,
  parseEditorDeepLink,
} from "../src/editor-link";

describe("agent links", () => {
  it("builds and parses open", () => {
    const url = buildAgentOpenUrl("/home/dev/waf");
    expect(url).toBe("laji-agent://open?workspace=%2Fhome%2Fdev%2Fwaf");
    expect(parseAgentDeepLink(url)).toEqual({ action: "open", workspace: "/home/dev/waf" });
  });

  it("parses legacy laji scheme", () => {
    expect(parseAgentDeepLink("laji://open?workspace=C%3A%5Cwork%5Cwaf")).toEqual({
      action: "open",
      workspace: "C:\\work\\waf",
    });
  });

  it("finds link in argv", () => {
    expect(agentDeepLinkFromArgv(["electron", "laji-agent://open?workspace=/w"])).toEqual({
      action: "open",
      workspace: "/w",
    });
  });

  it("parses oauth callback deep link", () => {
    expect(parseAgentDeepLink("laji-agent://oauth/callback?status=success&server=fs")).toEqual({
      action: "oauth",
      status: "success",
      server: "fs",
    });
  });
});

describe("editor links", () => {
  it("builds and parses file open", () => {
    const url = buildEditorFileUrl("/w", "src/foo.ts", 42);
    expect(parseEditorDeepLink(url)).toEqual({
      action: "file",
      workspace: "/w",
      relPath: "src/foo.ts",
      line: 42,
    });
  });

  it("rejects path traversal", () => {
    expect(parseEditorDeepLink("laji-editor://file?workspace=/w&path=..%2Fetc")).toBeNull();
    expect(() => buildEditorFileUrl("/w", "../etc")).toThrow();
  });

  it("builds open workspace", () => {
    const url = buildEditorOpenUrl("D:\\repo");
    expect(parseEditorDeepLink(url)).toEqual({ action: "open", workspace: "D:\\repo" });
  });

  it("finds link in argv", () => {
    expect(
      editorDeepLinkFromArgv(["laji-editor://file?workspace=/w&path=a.ts"]),
    ).toEqual({ action: "file", workspace: "/w", relPath: "a.ts", line: undefined });
  });
});
