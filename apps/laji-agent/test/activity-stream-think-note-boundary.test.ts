import { describe, expect, it } from "vitest";

import { isHeavyAssistantText, reasoningCapableFor } from "@laji/ui/activity-stream-lines";

/**
 * Think / Note boundary. Inverted default: mid-run prose is Think unless it is a
 * one-line announcement. Regression cases are taken verbatim from real session
 * logs where the old length-first rule misfiled analysis under "Note".
 */
describe("isHeavyAssistantText — Note: one-line announcements", () => {
  const notes = [
    "我来查一下苏州今天的天气。",
    "Now let me typecheck the app.",
    "Now the i18n keys for the laji-agent app.",
    "I'll retry creating the README now.",
    "开工。需求已明确",  // single sentence, short
    "Now the proto definitions (both copies).",
  ];
  for (const text of notes) {
    it(`Note · ${text.slice(0, 40)}`, () => {
      expect(isHeavyAssistantText(text)).toBe(false);
    });
  }
});

describe("isHeavyAssistantText — Think: everything substantive", () => {
  it("multi-line prose", () => {
    expect(isHeavyAssistantText("第一条\n第二条")).toBe(true);
  });

  it("markdown list / numbered plan", () => {
    expect(isHeavyAssistantText("- 改 desktop-messages\n- 改 ipc")).toBe(true);
    expect(isHeavyAssistantText("1. 先看代码 2. 再改")).toBe(true);
    expect(isHeavyAssistantText("第 1 步：建目录")).toBe(true);
  });

  it("reasoning connective on a single line", () => {
    expect(isHeavyAssistantText("不过关键是它会输出全文，可能非常大。")).toBe(true);
    expect(isHeavyAssistantText("Fixing this because the cache key is wrong")).toBe(true);
  });

  it("markdown emphasis / inline code / link", () => {
    expect(isHeavyAssistantText("现在实现显示名映射：在 `args.ts` 增加 `toolLabelKey`。")).toBe(true);
    expect(isHeavyAssistantText("**结论**：是渲染层的问题。")).toBe(true);
  });

  it("two sentences even when short", () => {
    expect(isHeavyAssistantText("两边各 18 条、键名完全一致。最后清理残留与类型对齐。")).toBe(true);
    expect(isHeavyAssistantText("Git works. Node was relocated to an nvm store.")).toBe(true);
  });

  it("long single sentence past the width budget", () => {
    expect(
      isHeavyAssistantText(
        "I'll investigate how the memory system works in this repo and then wire the settings panel to the same store.",
      ),
    ).toBe(true);
  });

  it("structured blocks", () => {
    expect(isHeavyAssistantText("## Completed")).toBe(true);
    expect(isHeavyAssistantText("| a | b |")).toBe(true);
    expect(isHeavyAssistantText("```ts\nconst a = 1;\n```")).toBe(true);
  });

  it("empty text is never heavy", () => {
    expect(isHeavyAssistantText("   ")).toBe(false);
  });

  it("real-log regressions that used to be misfiled as Note", () => {
    const promoted = [
      "现在我懂了。dev-windows.ps1 只编 apps/laji-agent（第 30 行 $DevAppRel = \"apps\\laji-agent\"），脚本注释第 1 行就写着 single Laji desktop app。让我确认下一步。",
      "明白了：左右各一个独立开关——左边是侧边栏，右边是文件栏。我做一份单文件 HTML 原型，里面放 5 套方案并排对比。",
      "I now have the complete chain. Let me update the todos and give the answer. But first, let me verify how RunView.metrics is populated.",
      "Now there's a subtlety: truncate_output truncates at MAX_TOOL_OUTPUT (32KiB), but for the non-spill inline case we want inline_max_bytes.",
    ];
    for (const text of promoted) {
      expect(isHeavyAssistantText(text)).toBe(true);
    }
  });
});

/**
 * Which authority decides the Think / Note split. The declared capability must win: a model
 * whose profile says it streams `reasoning_content` has already put its thinking in the
 * reasoning row, so its mid-run prose is narration no matter how long it looks.
 */
describe("reasoningCapableFor — capability bit beats the runtime signal", () => {
  it("a declared channel never falls back to text sniffing", () => {
    expect(reasoningCapableFor(true, false)).toBe(true);
  });

  it("a declared absence of a channel stays on the sniffing path", () => {
    expect(reasoningCapableFor(false, true)).toBe(false);
  });

  it("an unknown model follows this run's reasoning rows", () => {
    expect(reasoningCapableFor(undefined, true)).toBe(true);
    expect(reasoningCapableFor(undefined, false)).toBe(false);
  });
});
