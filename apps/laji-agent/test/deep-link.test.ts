import { describe, expect, it } from "vitest";

import { deepLinkFromArgv, parseDeepLink } from "../src/shared/deep-link";
import { buildAgentAskUrl, buildAgentPluginUrl } from "@laji/bridge-client/agent";

describe("laji-agent deep links", () => {
  it("parses open workspace", () => {
    expect(parseDeepLink("laji-agent://open?workspace=%2Fhome%2Fdev%2Fproj")).toEqual({
      action: "open",
      workspace: "/home/dev/proj",
    });
  });

  it("accepts legacy laji scheme", () => {
    expect(parseDeepLink("laji://open?workspace=/w")).toEqual({ action: "open", workspace: "/w" });
  });

  it("finds link in argv", () => {
    expect(deepLinkFromArgv(["electron", "laji-agent://open?workspace=/w"])).toEqual({
      action: "open",
      workspace: "/w",
    });
  });

  it("parses mcp oauth callback", () => {
    expect(parseDeepLink("laji-agent://oauth/callback?status=success&server=my-mcp")).toEqual({
      action: "oauth",
      status: "success",
      server: "my-mcp",
    });
  });

  it("parses ask with text and no workspace", () => {
    expect(parseDeepLink("laji-agent://ask?text=hello%20there")).toEqual({
      action: "ask",
      workspace: null,
      text: "hello there",
      from: null,
      run: null,
      pet: null,
    });
  });

  it("parses bare ask as focus-only", () => {
    expect(parseDeepLink("laji-agent://ask")).toEqual({
      action: "ask",
      workspace: null,
      text: "",
      from: null,
      run: null,
      pet: null,
    });
  });

  it("round-trips a built ask link with a workspace", () => {
    const url = buildAgentAskUrl({ text: "  桌宠问一句  ", workspace: "/home/dev/proj" });
    expect(parseDeepLink(url)).toEqual({
      action: "ask",
      workspace: "/home/dev/proj",
      text: "桌宠问一句",
      from: null,
      run: null,
      pet: null,
    });
  });

  it("marks the desktop pet as the ask source", () => {
    const url = buildAgentAskUrl({ text: "干活", from: "pet" });
    expect(url).toContain("from=pet");
    expect(parseDeepLink(url)).toEqual({
      action: "ask",
      workspace: null,
      text: "干活",
      from: "pet",
      run: null,
      pet: null,
    });
  });

  it("carries which pet asked so each one gets its own workspace", () => {
    const url = buildAgentAskUrl({ text: "干活", from: "pet", pet: "shenshen" });
    expect(url).toContain("pet=shenshen");
    expect(parseDeepLink(url)).toEqual({
      action: "ask",
      workspace: null,
      text: "干活",
      from: "pet",
      run: null,
      pet: "shenshen",
    });
  });

  it("drops a pet id that cannot be a directory name", () => {
    // 这个值会被拼成 `<userData>/Pet/<id>`：带分隔符/.. 的一律不接。
    for (const bad of ["../escape", "a/b", "a\\b", "..", "", " ", "名字"]) {
      const url = buildAgentAskUrl({ text: "hi", from: "pet", pet: bad });
      expect(parseDeepLink(url)).toMatchObject({ action: "ask", pet: null });
    }
  });

  it("ignores pet= on a non-pet ask", () => {
    expect(parseDeepLink("laji-agent://ask?text=hi&pet=shenshen")).toEqual({
      action: "ask",
      workspace: null,
      text: "hi",
      from: null,
      run: null,
      pet: null,
    });
  });

  it("ignores an unknown ask source", () => {
    expect(parseDeepLink("laji-agent://ask?text=hi&from=code")).toEqual({
      action: "ask",
      workspace: null,
      text: "hi",
      from: null,
      run: null,
      pet: null,
    });
  });

  it("carries the pet session so the app can open that exact chat", () => {
    const url = buildAgentAskUrl({ text: "", from: "pet", run: "run-42" });
    expect(url).toContain("run=run-42");
    expect(parseDeepLink(url)).toEqual({
      action: "ask",
      workspace: null,
      text: "",
      from: "pet",
      run: "run-42",
      pet: null,
    });
  });

  it("rejects ask with a relative workspace", () => {
    expect(parseDeepLink("laji-agent://ask?text=hi&workspace=relative/dir")).toBeNull();
  });

  describe("plugin entry links", () => {
    const key = "com.nerve.xiaoxiao-pet-manager#manager";

    it("parses an encoded entry key", () => {
      expect(parseDeepLink("laji-agent://plugin?key=com.nerve.xiaoxiao-pet-manager%23manager")).toEqual(
        { action: "plugin", key },
      );
    });

    it("keeps an unencoded # as part of the key", () => {
      // 手写链接的 `#` 会被当成 fragment；拼回去才对（否则入口 id 丢了，面板永远打不开）。
      expect(parseDeepLink(`laji-agent://plugin?key=${key}`)).toEqual({ action: "plugin", key });
    });

    it("round-trips a built link", () => {
      const url = buildAgentPluginUrl(key);
      expect(url).toContain("key=com.nerve.xiaoxiao-pet-manager%23manager");
      expect(parseDeepLink(url)).toEqual({ action: "plugin", key });
    });

    it("rejects a key without an entry id", () => {
      expect(parseDeepLink("laji-agent://plugin?key=com.nerve.laji-pet")).toBeNull();
      expect(parseDeepLink("laji-agent://plugin")).toBeNull();
    });

    it("refuses to build a malformed key", () => {
      expect(() => buildAgentPluginUrl("no-entry")).toThrow();
    });
  });
});
