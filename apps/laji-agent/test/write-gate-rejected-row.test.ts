import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "@laji/ui/activity-stream-group";
import { StreamLineBody } from "@laji/ui/components/ActivityStreamFeed";

/**
 * 写入门控退回（内容超限 / 根目录验证产物）的实机渲染口径（2026-10-11）：
 * 原因已经在写入块的 body 里（preview 那行），块外不再重复那行英文 wire。
 */

const GATE_REASON =
  "this call's new content (1 op(s), largest `docs/prototypes/harness-process-collapse-settings-preview.html`) " +
  "is 18000 bytes (~4500 tokens), above the 12288-byte single-call limit. A tool call that large gets cut off " +
  "mid-JSON when it hits the output token limit, and nothing is written.";

const PATH = "docs/prototypes/harness-process-collapse-settings-preview.html";

function writeLine(output: string, writePreview?: string): StreamLineData {
  const tool: ToolItem = {
    kind: "tool",
    id: "w1",
    callId: "w1",
    toolName: "builtin:apply_patch",
    argumentsJson: JSON.stringify({ path: PATH, hunks: [] }),
    state: "failed",
    output,
    outputBytes: new TextEncoder().encode(output).length,
    startedAtMs: 0,
    durationMs: 1,
    writePreview,
  };
  return { key: "w1", kind: "tool-write", path: PATH, preview: "", failed: true, running: false, tool };
}

function render(line: StreamLineData): string {
  return renderToStaticMarkup(
    createElement(StreamLineBody, {
      line,
      runId: "r1",
      terminal: true,
      reasoningCapable: true,
      todoPanelShownRef: { current: false },
      onApprove: () => {},
      onOpenDiff: () => {},
      onOpenFile: () => {},
    }),
  );
}

describe("write-gate rejected row", () => {
  it("keeps the reason inside the write block and drops the outer wire line", () => {
    const html = render(writeLine(`rejected: ${GATE_REASON}`, `(will fail) ${GATE_REASON}`));
    expect(html).toContain("(will fail) this call&#x27;s new content");
    expect(html).not.toContain("activity-stream-error-body");
    expect(html).not.toContain("rejected: this call");
  });

  it("still shows the outer wire line when the block has no preview to repeat it", () => {
    const html = render(writeLine(`rejected: ${GATE_REASON}`));
    expect(html).toContain("activity-stream-error-body");
    expect(html).toContain("rejected: this call");
  });
});
