import { describe, expect, it, vi } from "vitest";
import { renderMarkdownHtml } from "../src/legacy/pipeline";
import { defaultRichContentRegistry } from "../src/legacy/default-registry";
import { splitMarkdownSegments } from "../src/legacy/segments";

vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

describe("GitHub Alerts rendering", () => {
  it("renders all five GitHub alert variants", () => {
    const md = [
      "> [!NOTE]\n> Background context here.",
      "> [!TIP]\n> Helpful optimization.",
      "> [!IMPORTANT]\n> Essential requirement.",
      "> [!WARNING]\n> Breaking change ahead.",
      "> [!CAUTION]\n> High-risk action.",
    ].join("\n\n");
    const html = renderMarkdownHtml(md);
    expect(html).toContain("md-alert--note");
    expect(html).toContain("md-alert--tip");
    expect(html).toContain("md-alert--important");
    expect(html).toContain("md-alert--warning");
    expect(html).toContain("md-alert--caution");
    expect(html).toContain("Background context here.");
    expect(html).toContain("High-risk action.");
  });

  it("keeps ordinary blockquotes unchanged", () => {
    const html = renderMarkdownHtml("> Just a regular quote.");
    expect(html).toContain("<blockquote>");
    expect(html).not.toContain("md-alert");
  });
});

describe("KaTeX math rendering", () => {
  it("renders inline and block math", () => {
    const html = renderMarkdownHtml("Inline $E = mc^2$ and \\(a + b\\).\n\n$$\n\\sum_{i=1}^n i\n$$");
    expect(html).toContain("md-math-inline");
    expect(html).toContain("md-math-block");
    expect(html).toContain("katex");
  });

  it("does not treat currency values as inline math", () => {
    const html = renderMarkdownHtml("Price is $100 or $200 today.");
    expect(html).not.toContain("md-math-inline");
    expect(html).toContain("$100 or $200");
  });
});

describe("Carousel fenced block parsing", () => {
  it("splits carousel slides by <!-- slide -->", () => {
    const md = [
      "````carousel",
      "### Option A",
      "First slide content",
      "<!-- slide -->",
      "### Option B",
      "```ts",
      "const x = 1;",
      "```",
      "````",
    ].join("\n");
    const segs = splitMarkdownSegments(md, defaultRichContentRegistry, false);
    expect(segs).toHaveLength(1);
    const seg = segs[0]!;
    expect(seg.kind).toBe("fence");
    if (seg.kind === "fence" && seg.block?.kind === "carousel") {
      expect(seg.block.slides).toHaveLength(2);
      expect(seg.block.slides[0]).toContain("Option A");
      expect(seg.block.slides[1]).toContain("const x = 1;");
    } else {
      throw new Error("Expected carousel rich block");
    }
  });
});

describe("Inline widget fenced block parsing", () => {
  it("parses widget and generative-ui blocks without workspace files", () => {
    const md = "```widget\n<button onclick=\"lajiSendToChat('Choose B')\">Option B</button>\n```";
    const segs = splitMarkdownSegments(md, defaultRichContentRegistry, false);
    expect(segs).toHaveLength(1);
    const seg = segs[0]!;
    expect(seg.kind).toBe("fence");
    if (seg.kind === "fence" && seg.block?.kind === "widget") {
      expect(seg.block.html).toContain("Option B");
    } else {
      throw new Error("Expected widget rich block");
    }
  });
});

describe("YAML frontmatter stripping", () => {
  it("strips leading YAML frontmatter before rendering", () => {
    const md = [
      "---",
      "title: Laji 全局快捷键",
      "status: draft",
      "updated: 2026-02-14",
      "---",
      "",
      "# 正文标题",
      "",
      "正文内容。",
    ].join("\n");
    const html = renderMarkdownHtml(md);
    expect(html).not.toContain("status: draft");
    expect(html).not.toContain("<hr");
    expect(html).toContain("<h1");
    expect(html).toContain("正文标题");
  });

  it("preserves ordinary thematic breaks inside markdown", () => {
    const md = "第一段\n\n---\n\n第二段";
    const html = renderMarkdownHtml(md);
    expect(html).toContain("<hr");
    expect(html).toContain("第一段");
    expect(html).toContain("第二段");
  });
});
