import { describe, expect, it } from "vitest";

import type { TodoEntry } from "@laji/client-core/shared/events";
import type { RunItem, ToolItem } from "@laji/client-core/shared/model";
import { makeWebviewI18n } from "@laji/ui/i18n";
import { pickRunFoldSummary } from "@laji/ui/run-fold-summary";

const i18n = makeWebviewI18n("zh-CN");
const t = i18n.t as (key: string, vars?: Record<string, string | number>) => string;

function tool(partial: Pick<ToolItem, "id" | "toolName" | "argumentsJson"> & Partial<ToolItem>): ToolItem {
  return {
    kind: "tool",
    callId: partial.id,
    state: "ok",
    output: "",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
    ...partial,
  };
}

function read(id: string, path: string): ToolItem {
  return tool({ id, toolName: "builtin:read_file", argumentsJson: JSON.stringify({ path }) });
}

function todo(id: string, content: string, status: TodoEntry["status"]): TodoEntry {
  return { id, content, status };
}

function call(items: RunItem[], todos: TodoEntry[] = [], finalAssistantId: string | null = null) {
  return pickRunFoldSummary({ items, todos, finalAssistantId, t, tn: i18n.tn, now: 0 });
}

describe("pickRunFoldSummary", () => {
  it("prefers the model's own in_progress step over any tool row", () => {
    const summary = call(
      [read("t1", "packages/laji-ui/src/ui-styles.css")],
      [todo("a", "拷贝纸墨皮肤", "completed"), todo("b", "落地折叠条", "in_progress")],
    );
    expect(summary).toEqual({ kind: "doing", text: "落地折叠条" });
  });

  it("falls to the first pending step, so a truncated run says what is left", () => {
    const summary = call(
      [read("t1", "docs/prototypes/harness-run-fold-styles.html")],
      [todo("a", "拷贝纸墨皮肤", "completed"), todo("b", "落地折叠条", "pending")],
    );
    expect(summary).toEqual({ kind: "next", text: "落地折叠条" });
  });

  it("reports the last completed step once the list is closed", () => {
    const summary = call(
      [],
      [todo("a", "拷贝纸墨皮肤", "completed"), todo("b", "落地折叠条", "completed")],
    );
    expect(summary).toEqual({ kind: "done", text: "落地折叠条" });
  });

  it("clips a long step instead of letting the line wrap", () => {
    const long = "落地折叠条".repeat(20);
    const summary = call([], [todo("a", long, "in_progress")]);
    expect(summary?.text.length).toBe(49);
    expect(summary?.text.endsWith("…")).toBe(true);
  });

  it("falls back to the last tool row when no list exists (two-step jobs skip it)", () => {
    const summary = call([
      read("t1", "packages/laji-ui/src/ui-styles.css"),
      { kind: "reasoning", id: "r1", text: "现在收口折叠条" },
      read("t2", "docs/prototypes/harness-run-fold-styles.html"),
    ]);
    expect(summary?.kind).toBe("tool");
    expect(summary?.text).toContain("harness-run-fold-styles.html");
    expect(summary?.text).not.toContain("ui-styles.css");
  });

  it("summarizes a shell fallback by its command and truncates long ones", () => {
    const command = "npm run test:laji-ui -- --reporter=verbose --runInBand --silent --workers=1";
    const summary = call([
      tool({ id: "s1", toolName: "builtin:run_terminal", argumentsJson: JSON.stringify({ command }) }),
    ]);
    expect(summary?.kind).toBe("tool");
    expect(summary?.text).toContain("npm run test:laji-ui");
    expect(summary?.text.endsWith("…")).toBe(true);
    expect(summary!.text.length).toBeLessThan(command.length);
  });

  it("returns null when there is neither a list nor a tool row", () => {
    expect(call([])).toBeNull();
    expect(call([{ kind: "reasoning", id: "r1", text: "先想想" }])).toBeNull();
  });
});
