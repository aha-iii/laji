import { describe, expect, it } from "vitest";

import { buildSessionShareSnapshot, redactPaths, renderShareHtml, sessionShareFilename, sessionShareTitle } from "../src/shared/export";
import type { ConversationState } from "../src/shared/model";

const sample: ConversationState = {
  runs: [
    {
      runId: "r1",
      prompt: "1+1=?",
      parentRunId: null,
      mode: "ask",
      modelId: "test/model",
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 1,
      replay: false,
      status: "completed",
      items: [{ kind: "assistant", id: "a1", text: "2" }],
      metrics: null,
      error: null,
      lastSeq: 1,
      endedAtMs: 2,
      streamError: null,
      changes: null,
      restored: null,
      todos: [],
      contextBreakdown: null,
      queryRefined: null,
      lastCompaction: null,
    },
  ],
};

describe("buildSessionShareSnapshot", () => {
  it("builds title and redacts empty conversation", () => {
    expect(buildSessionShareSnapshot({ runs: [] }, { workspaceName: "w" })).toBeNull();
    const snap = buildSessionShareSnapshot(sample, { workspaceName: "demo" });
    expect(snap?.title).toBe("1+1=?");
    expect(snap?.runs[0]?.items.some((i) => i.kind === "assistant")).toBe(true);
  });

  it("redacts absolute paths", () => {
    expect(redactPaths("read /home/user/secret/project/foo.rs")).toContain("foo.rs");
    expect(redactPaths("read /home/user/secret/project/foo.rs")).not.toContain("/home/user");
  });
});

describe("renderShareHtml", () => {
  it("escapes script tags in prompts", () => {
    const conv: ConversationState = {
      runs: [
        {
          ...sample.runs[0]!,
          prompt: "<script>alert(1)</script>",
          items: [{ kind: "assistant", id: "a1", text: "ok" }],
        },
      ],
    };
    const snap = buildSessionShareSnapshot(conv, { workspaceName: "w" })!;
    const html = renderShareHtml(snap, conv);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('class="user-msg-body"');
    expect(html).toContain('class="assistant-answer"');
    expect(html).toContain('class="nd-root nd-ui-laji"');
    expect(html).toContain('class="run run-stream"');
    expect(html).toContain('class="conversation"');
  });

  it("truncates long titles", () => {
    const long = "x".repeat(100);
    expect(sessionShareTitle({ runs: [{ ...sample.runs[0]!, prompt: long }] }).length).toBeLessThanOrEqual(60);
  });
});

describe("sessionShareFilename", () => {
  it("strips unsafe characters", () => {
    expect(sessionShareFilename('foo/bar:baz')).toBe("foobarbaz.html");
  });
});
