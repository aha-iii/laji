import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "@laji/ui/activity-stream-group";
import { StreamLineBody } from "@laji/ui/components/ActivityStreamFeed";
import { buildHarnessStreamModel } from "@laji/ui/harness-stream-kind";
import { makeWebviewI18n } from "@laji/ui/i18n";

/**
 * 参数被硬截断的写入失败行：解析不出 path，`Write · <动词> <行名>` 里的行名不能拿工具标签兜底
 * —— 标签与动词同词，会渲染成 `Write · 编辑文件 编辑文件`。口径：回退到参数摘要（用户选定）。
 */

const t = makeWebviewI18n("zh-CN").t;

function failedApplyPatch(argumentsJson: string, detail?: string): StreamLineData {
  const output = "tool error: invalid arguments: expected `,` or `}` at line 1 column 27";
  const tool: ToolItem = {
    kind: "tool",
    id: "w1",
    callId: "w1",
    toolName: "builtin:apply_patch",
    argumentsJson,
    state: "failed",
    output,
    outputBytes: new TextEncoder().encode(output).length,
    startedAtMs: 0,
    durationMs: 1,
  };
  return {
    key: "w1",
    kind: "tool-plain",
    label: t("stream.toolCallFailed", { tool: "编辑文件" }),
    detail,
    faded: false,
    failed: true,
    tool,
  };
}

describe("write row name fallback", () => {
  it("falls back to the args snippet when the arguments never parsed", () => {
    const args = '{"path":"docs/prototypes/harness-process-collapse-settings-preview.html","hunks":[{"old":"…';
    const model = buildHarnessStreamModel(failedApplyPatch(args, args), t);
    expect(model?.verb).toBe("编辑文件");
    expect(model?.name).toBe(args);
    expect(model?.name).not.toBe(model?.verb);
    expect(model?.path).toBeUndefined();
  });

  it("keeps the file name when the path is present", () => {
    const model = buildHarnessStreamModel(failedApplyPatch('{"path":"a/b/page.html","hunks":[]}'), t);
    expect(model?.name).toBe("page.html");
    expect(model?.verb).toBe("编辑文件");
  });

  it("renders the snippet as the row name, wire line still below", () => {
    const args = '{"path":"docs/prototypes/harness-process-collapse-settings-preview.html","hunks":[{"old":"…';
    const html = renderToStaticMarkup(
      createElement(StreamLineBody, {
        line: failedApplyPatch(args, args),
        runId: "r1",
        terminal: true,
        allRunItems: [],
        reasoningCapable: true,
        todoPanelShownRef: { current: false },
        onApprove: () => {},
        onOpenDiff: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(html).toContain("harness-stream-name");
    expect(html).toContain("docs/prototypes/harness-process-collapse-settings-preview.html");
    // 块内没有原因（无 path / 无 preview）⇒ 块外那行必须还在。
    expect(html).toContain("activity-stream-error-body");
  });
});
