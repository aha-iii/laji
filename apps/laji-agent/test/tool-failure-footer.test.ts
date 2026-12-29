import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "@laji/ui/activity-stream-group";
import { skipInlineFailureOutput } from "@laji/ui/tool-failure-format";

const PATCH_REJECTED =
  "patch rejected; no files were changed:\n" +
  "  op 0 (docs/prototypes/harness-approval-countdown-preview.js): hunk 5: old text not found " +
  "(closest window similarity 0.83, below 0.9). Re-read the file and copy the exact text.";

const GATE_REASON =
  "this call's new content (1 op(s), largest `docs/prototypes/harness-approval-countdown-preview.js`) " +
  "is 18000 bytes (~4500 tokens), above the 12288-byte single-call limit.";

const GATE_REJECTED = `rejected: ${GATE_REASON}`;

function tool(partial: Pick<ToolItem, "id" | "toolName" | "argumentsJson"> & Partial<ToolItem>): ToolItem {
  return {
    kind: "tool",
    callId: partial.id,
    state: partial.state ?? "ok",
    output: partial.output ?? "",
    outputBytes: new TextEncoder().encode(partial.output ?? "").length,
    startedAtMs: 0,
    durationMs: 1,
    ...partial,
  };
}

/** A finished write row — the shape `buildStreamLines` emits for `builtin:apply_patch`. */
function writeLine(output: string, failed = true, writePreview?: string): StreamLineData {
  return {
    key: "w1",
    kind: "tool-write",
    path: "docs/prototypes/harness-approval-countdown-preview.js",
    preview: "",
    failed,
    running: false,
    tool: tool({
      id: "w1",
      toolName: "builtin:apply_patch",
      argumentsJson: '{"path":"docs/prototypes/harness-approval-countdown-preview.js","hunks":[]}',
      output,
      state: failed ? "failed" : "ok",
      writePreview,
    }),
  };
}

describe("skipInlineFailureOutput", () => {
  it("hides the wire text for a rejected patch — the row keeps only the red file name", () => {
    expect(skipInlineFailureOutput(writeLine(PATCH_REJECTED))).toBe(true);
  });

  it("still shows the output of a generic failed write", () => {
    expect(skipInlineFailureOutput(writeLine("cannot write docs/a.md: EACCES"))).toBe(false);
  });

  it("keeps the already-hidden failure classes hidden", () => {
    expect(
      skipInlineFailureOutput(
        writeLine("denied by policy:deny: sandbox is read-only; write/execute tools are disabled"),
      ),
    ).toBe(true);
    expect(skipInlineFailureOutput(writeLine("run cancelled before the tool finished"))).toBe(true);
  });

  it("hides the wire text for a write-gate rejection whose reason is already in the block", () => {
    expect(skipInlineFailureOutput(writeLine(GATE_REJECTED, true, `(will fail) ${GATE_REASON}`))).toBe(true);
  });

  it("keeps the wire text when the block has no preview to repeat it", () => {
    expect(skipInlineFailureOutput(writeLine(GATE_REJECTED))).toBe(false);
    expect(skipInlineFailureOutput(writeLine(GATE_REJECTED, true, "--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@"))).toBe(false);
  });

  it("keeps the wire text when the arguments never parsed (nothing inside the block)", () => {
    // 参数被截断 ⇒ 没有 path、没有 preview ⇒ 写入块 body 是空的，块外那行是唯一的说明。
    expect(
      skipInlineFailureOutput(
        writeLine("tool error: tool error: invalid arguments: expected `,` or `}` at line 1 column 27"),
      ),
    ).toBe(false);
  });

  it("never hides anything on a successful or empty row", () => {
    expect(skipInlineFailureOutput(writeLine(PATCH_REJECTED, false))).toBe(false);
    expect(skipInlineFailureOutput(writeLine(""))).toBe(false);
  });
});
