import { describe, expect, it } from "vitest";

import {
  splitMemoryFromDynamicContextMessages,
  splitMemoryFromDynamicContextText,
} from "../src/shared/model-interaction-log";

describe("splitMemoryFromDynamicContextText", () => {
  it("splits semantic recall and session summaries", () => {
    const body = `[Context]
# Memory

Treat verified entries as facts.

## Project memory (verified)
- [verified] use WSL for cargo

# Recent workspace sessions (other agents/tasks in this workspace; verify paths before reuse)

## Fix readme
- outcome: done

# Workspace context
REPO MAP HERE`.replace(/^\[Context\]\n/, "");

    const m = splitMemoryFromDynamicContextText(body);
    expect(m.semanticRecall).toContain("use WSL for cargo");
    expect(m.semanticRecall).toContain("# Memory");
    expect(m.sessionSummaries).toContain("Fix readme");
    expect(m.otherDynamic).toContain("REPO MAP");
  });

  it("reads dynamic context messages with prefix", () => {
    const m = splitMemoryFromDynamicContextMessages([
      {
        role: "user",
        content:
          "[Context]\n# Memory\n\n## Project memory (verified)\n- fact one\n\n# Workspace context\nmap",
      },
    ]);
    expect(m.semanticRecall).toContain("fact one");
    expect(m.otherDynamic).toContain("map");
  });
});
