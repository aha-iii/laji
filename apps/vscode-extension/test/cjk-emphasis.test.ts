import { describe, expect, it, vi } from "vitest";

// renderMarkdownHtml pipes through DOMPurify, which needs a browser window.
// The suite runs in plain node — stub it as identity so the marked pipeline
// under test still executes end to end.
vi.mock("dompurify", () => ({
  default: {
    sanitize: (html: string) => html,
    addHook: () => undefined,
  },
}));

import {
  normalizeAssistantAnswer,
  renderMarkdownHtml,
  repairCjkEmphasis,
  repairMarkdownForRender,
} from "@laji/markdown-render";

describe("repairCjkEmphasis", () => {
  it("fixes bold whose opener touches a quote after a CJK word (screenshot case)", () => {
    const src = '所以**"忘记"永远是软删除**： `revoked = 1`';
    const html = renderMarkdownHtml(src);
    expect(html).toContain("<strong>");
    expect(html).not.toContain("**");
  });

  it("fixes bold sandwiched between CJK words and curly quotes", () => {
    const html = renderMarkdownHtml("前文**“引号”内容**后文");
    expect(html).toContain("<strong>");
    expect(html).not.toContain("**");
  });

  it("fixes closer side when content ends with punctuation before a CJK word", () => {
    const html = renderMarkdownHtml('他说**"你好"**世界');
    expect(html).toContain("<strong>");
    expect(html).not.toContain("**");
  });

  it("leaves already-working CJK bold untouched", () => {
    const src = "中文**加粗**中文";
    expect(repairCjkEmphasis(src)).toBe(src);
    const html = renderMarkdownHtml(src);
    expect(html).toContain("<strong>加粗</strong>");
  });

  it("leaves bold at line start / before punctuation untouched", () => {
    expect(repairCjkEmphasis("**标题**：说明")).toBe("**标题**：说明");
    expect(repairCjkEmphasis('**"开头"即可**')).toBe('**"开头"即可**');
  });

  it("does not touch inline code spans", () => {
    expect(repairCjkEmphasis('前 `**"原样"**` 后')).toBe('前 `**"原样"**` 后');
  });

  it("does not touch fenced code blocks", () => {
    const md = '```rust\nlet s = **"x"**;\n```';
    expect(repairCjkEmphasis(md)).toBe(md);
  });

  it("is idempotent", () => {
    const src = '所以**"忘记"永远是软删除**：和 **"另一处"**文案';
    const once = repairCjkEmphasis(src);
    expect(repairCjkEmphasis(once)).toBe(once);
  });

  it("repairs strikethrough too", () => {
    const html = renderMarkdownHtml('带 ~~"删除线"~~ 标记哦');
    expect(html).toContain("<del>");
    expect(html).not.toContain("~~");
  });

  it("keeps bold titles with digits working", () => {
    expect(repairCjkEmphasis("**6. 标题**")).toBe("**6. 标题**");
  });

  it("does not pair across underscores in identifiers", () => {
    expect(repairCjkEmphasis("some_var other_var")).toBe("some_var other_var");
  });
});

describe("repairMarkdownForRender cjk emphasis integration", () => {
  it("repairs the screenshot line end to end", () => {
    const raw = '所以**"忘记"永远是软删除**： `revoked = 1`；`correct_memory` 是新条目。';
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).not.toContain('**"');
    const html = renderMarkdownHtml(fixed);
    expect(html).toContain("<strong>");
    expect(html).not.toContain("**");
  });
});

describe("normalizeAssistantAnswer keeps bold intact", () => {
  it("does not strip emphasis markers from the screenshot line", () => {
    const out = normalizeAssistantAnswer('所以**"忘记"永远是软删除**： `revoked = 1`', { streaming: false });
    expect(out).toContain('**"忘记"永远是软删除**');
  });
});
