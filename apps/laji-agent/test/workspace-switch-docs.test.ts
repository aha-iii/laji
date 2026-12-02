import { describe, expect, it } from "vitest";

import { openDocsAfterWorkspaceSwitch } from "../src/renderer/state/workspace-switch";

const docs = [{ id: "doc-1", kind: "file", path: "src/only-in-one.ts" }];

describe("openDocsAfterWorkspaceSwitch", () => {
  it("drops tabs that belonged to the previous workspace", () => {
    expect(openDocsAfterWorkspaceSwitch("/w/one", "/w/two", docs, "doc-1")).toEqual({
      docs: [],
      activeDocId: null,
    });
  });

  it("keeps tabs when the same workspace is re-pushed (settings refresh, run switch)", () => {
    expect(openDocsAfterWorkspaceSwitch("/w/one", "/w/one", docs, "doc-1")).toEqual({
      docs,
      activeDocId: "doc-1",
    });
  });

  it("treats a first mount (no previous workspace) as a switch", () => {
    expect(openDocsAfterWorkspaceSwitch(undefined, "/w/one", docs, "doc-1")).toEqual({
      docs: [],
      activeDocId: null,
    });
  });

  it("clears tabs when the workspace is closed", () => {
    expect(openDocsAfterWorkspaceSwitch("/w/one", null, docs, "doc-1")).toEqual({
      docs: [],
      activeDocId: null,
    });
  });
});
