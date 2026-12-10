import { describe, expect, it, vi } from "vitest";

// 这套用例专门盯代码块右上角那个复制按钮。线上症状：按钮是个空方块（图标看不见），
// 悬浮提示是 “◆copy◆”。
//
// 仓库跑的是 plain node，没有 DOM，真 DOMPurify 在 node 下会直接报 `sanitize is not a
// function`（所以同目录 rich-content.test.ts 把它 mock 成恒等）。这里换成一个只复刻两条
// 浏览器行为的替身，好让管线本身的“顺序/白名单”被真正检验到：
//   1. sanitize 走一遍 HTML 解析，属性值里的 U+0000 会被归一成 U+FFFD；
//   2. 只开 `USE_PROFILES.html` 时白名单里没有 SVG 元素，`<svg>`/`<path>` 被整段剥掉。
vi.mock("dompurify", () => ({
  default: {
    sanitize: (html: string, opts?: { USE_PROFILES?: { html?: boolean; svg?: boolean } }) => {
      let out = html.split("\u0000").join("\uFFFD");
      if (opts?.USE_PROFILES?.svg !== true) out = out.replace(/<svg[\s\S]*?<\/svg>/g, "");
      return out;
    },
    addHook: () => undefined,
  },
}));

import { renderMarkdownHtml } from "@laji/markdown-render";

describe("code-block copy button", () => {
  const html = renderMarkdownHtml("```\nconst a = 1;\n```", "复制");

  it("carries the localised label, not the raw placeholder token", () => {
    expect(html).toContain('title="复制"');
    expect(html).toContain('aria-label="复制"');
    expect(html).not.toContain("\u0000");
    expect(html).not.toContain("\uFFFD");
  });

  it("keeps the copy icon through the sanitiser", () => {
    expect(html).toContain("<svg");
    expect(html).toContain("<path");
  });
});
