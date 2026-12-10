import { describe, expect, it, vi } from "vitest";

import { linkifyFilePaths } from "../src/legacy/linkify-paths";
import { renderMarkdownHtml } from "../src/legacy/pipeline";

// Exercise the marked pipeline under the Node test environment.
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

describe("Markdown file locations", () => {
  it("recognizes the Chinese filename with a space in the acceptance table", () => {
    const dir = ".laji/scratch/20261210-link-preview-acceptance-1/";
    const path = `${dir}链接 验收.md`;
    const source = ["| 对象 | 结果 |", "| --- | --- |", `| \`${path}\` | 673 字节 |`, `| \`${dir}缺失的说明.md\` | 不存在 |`].join("\n");
    const html = renderMarkdownHtml(source, undefined, undefined, false);
    expect(html).toContain(`class="md-file-reference" data-file-path="${path}"`);
    expect(html.match(/class="md-file-dir">\.laji\/scratch\/20261210-link-preview-acceptance-1\//g)).toHaveLength(2);
    expect(html).toContain('<span class="md-file-name">链接 验收.md</span>');
  });

  it("recognizes a Windows inline-code path with spaces, parentheses and source lines", () => {
    const path = "D:/My Project/交付（终版）)/链接 验收.md";
    const html = renderMarkdownHtml(`\`${path}:3-5\``);
    expect(html).toContain(`data-file-path="${path}" data-file-line="3" data-file-end-line="5"`);
    expect(html).toContain('<span class="md-file-name">链接 验收.md</span>');
  });

  it("preserves descriptive Markdown labels containing slashes", () => {
    const html = renderMarkdownHtml("[Read/write behavior](src/main.ts:20)");
    expect(html).toContain('<span class="md-file-name">Read/write behavior</span>');
    expect(html).not.toContain("md-file-dir");
  });

  it("renders the three historical source links without exposing their Markdown syntax", () => {
    const source = [
      "- [`ensure_workspace_laji()`](crates/laji-core/src/workspace.rs#L413) 创建目录",
      "- [新增 `LAJI_DIR` 常量并导出](crates/laji-core/src/lib.rs#L5)",
      "- [`create_run` 校验工作区后调用](crates/laji-host/src/services/session.rs#L62)",
    ].join("\n");
    expect(linkifyFilePaths(source)).toBe(source);
    const html = renderMarkdownHtml(source);
    expect(html.match(/data-file-path=/g)).toHaveLength(3);
    expect(html).toContain('data-file-path="crates/laji-core/src/workspace.rs" data-file-line="413"');
    expect(html).toContain('data-file-path="crates/laji-core/src/lib.rs" data-file-line="5"');
    expect(html).toContain('data-file-path="crates/laji-host/src/services/session.rs" data-file-line="62"');
    expect(html).toContain("<code>create_run</code> 校验工作区后调用");
    expect(html).not.toMatch(/#L\d|md-file:|`/);
  });

  it("keeps multiline and emphasized Markdown links intact beside bare file paths", () => {
    const explicit = "**先看 [`src/a.ts`\n  入口](<D:/工作区 /src/a.ts:42-48>)**";
    const html = renderMarkdownHtml(`${explicit}\n另见 src/b.ts:20`);
    expect(html).toContain('data-file-path="D:/工作区 /src/a.ts" data-file-line="42" data-file-end-line="48"');
    expect(html).toContain('data-file-path="src/b.ts" data-file-line="20"');
  });

  it("keeps an external link with a code label as a web link", () => {
    const html = renderMarkdownHtml("[`src/a.ts`](https://example.com/source/src/a.ts#L42)");
    expect(html).toContain('href="https://example.com/source/src/a.ts#L42"');
    expect(html).toContain("<code>src/a.ts</code>");
    expect(html).not.toContain("data-file-path");
  });

  it("renders the matching line range only once when the label repeats it", () => {
    const path = "D:/laji/链接 验收.md";
    const html = renderMarkdownHtml(
      `[链接 验收.md 第 3–5 行](<${path}:3-5>)`,
      "复制",
      (line, endLine) => `第 ${line}–${endLine} 行`,
    );
    expect(html).toContain('data-file-line="3" data-file-end-line="5"');
    expect(html).toContain('class="md-file-name">链接 验收.md</span>');
    expect(html.match(/第 3–5 行/g)).toHaveLength(1);
  });

  it("drops leaked model special tokens instead of showing the placeholder name", () => {
    const html = renderMarkdownHtml("先说清楚 <|place_holder_mm_span_0441|> 然后继续");
    expect(html).not.toContain("place_holder");
    expect(html).not.toContain("<|");
    expect(html).toContain("先说清楚");
    expect(html).toContain("然后继续");
  });
});
