import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import {
  buildGatePullView,
  gatePullBodyGroups,
  gatePullRowFields,
  NAME_MAX_CHARS,
} from "@laji/ui/gate-pull-display";

const t = ((key: string, vars?: Record<string, string | number>): string => {
  const table: Record<string, string> = {
    "gate.verb.clearing": "正在取回",
    "gate.verb.clear": "取回",
    "gate.group.cleared": "原文",
  };
  if (key === "gate.clearedChars") return `${vars?.n ?? 0} 字符`;
  return table[key] ?? key;
}) as Parameters<typeof gatePullRowFields>[1];

function tool(partial: Partial<ToolItem> & Pick<ToolItem, "id" | "callId" | "toolName">): ToolItem {
  return {
    kind: "tool",
    argumentsJson: "{}",
    output: "",
    state: "ok",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
    ...partial,
  };
}

function clearedTool(partial: Partial<ToolItem> = {}): ToolItem {
  return tool({ id: "t1", callId: "c1", toolName: "builtin:read_cleared_result", ...partial });
}

describe("gatePullRowFields：取回行四槽口径（动词两态 / 名字 call_id / meta 字符数）", () => {
  it("名字位给 call_id、meta 给字符数、动词是「取回」", () => {
    const fields = gatePullRowFields(
      clearedTool({ argumentsJson: '{"call_id":"call-7"}', output: "12345" }),
      t,
    );
    expect(fields.verb).toBe("取回");
    expect(fields.name).toBe("call-7");
    expect(fields.meta).toBe("5 字符");
  });

  it("跑动中动词是「正在取回」，还没有字符数", () => {
    const fields = gatePullRowFields(
      clearedTool({ argumentsJson: '{"call_id":"call-9"}', state: "running" }),
      t,
    );
    expect(fields.verb).toBe("正在取回");
    expect(fields.name).toBe("call-9");
    expect(fields.meta).toBeUndefined();
  });

  it("call_id 超过名字位上限时截断并加省略号", () => {
    const long = "x".repeat(NAME_MAX_CHARS + 10);
    const fields = gatePullRowFields(
      clearedTool({ argumentsJson: JSON.stringify({ call_id: long }) }),
      t,
    );
    expect(Array.from(fields.name)).toHaveLength(NAME_MAX_CHARS + 1);
    expect(fields.name.endsWith("…")).toBe(true);
  });

  it("没有 call_id 时名字位为空串（由行渲染跳过）", () => {
    const fields = gatePullRowFields(clearedTool({ argumentsJson: "{}" }), t);
    expect(fields.name).toBe("");
  });

  it("返回体首尾空白不计入字符数", () => {
    const fields = gatePullRowFields(clearedTool({ output: "  abc  \n" }), t);
    expect(fields.meta).toBe("3 字符");
  });
});

describe("gatePullBodyGroups：展开体给取回的原文", () => {
  it("有返回体时给一组「原文」", () => {
    const groups = gatePullBodyGroups(clearedTool({ output: "这是被清掉的原始输出" }), t);
    expect(groups).toEqual([{ title: "原文", items: [{ value: "这是被清掉的原始输出" }] }]);
  });

  it("返回体里的 markdown 标记被剥掉（展开体是纯文本）", () => {
    const groups = gatePullBodyGroups(clearedTool({ output: "结论**：没有创建 `x.html`**" }), t);
    expect(groups[0]!.items[0]!.value).toBe("结论：没有创建 x.html");
  });

  it("没有返回体时不给可展开内容", () => {
    expect(gatePullBodyGroups(clearedTool({ output: "" }), t)).toEqual([]);
    expect(buildGatePullView(clearedTool({ output: "" }), t).groups).toEqual([]);
  });
});

describe("buildGatePullView：行字段 + 展开体合并", () => {
  it("同一份数据既出行字段也出展开体", () => {
    const view = buildGatePullView(
      clearedTool({ argumentsJson: '{"call_id":"call-7"}', output: "12345" }),
      t,
    );
    expect(view.verb).toBe("取回");
    expect(view.name).toBe("call-7");
    expect(view.meta).toBe("5 字符");
    expect(view.groups).toEqual([{ title: "原文", items: [{ value: "12345" }] }]);
  });
});
