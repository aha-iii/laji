import { describe, expect, it } from "vitest";

import { enhanceMarkdownFileChips } from "../src/legacy/enhance-markdown-file-chips";
import { decodeFileLinkTarget, linkifyFilePaths } from "../src/legacy/linkify-paths";

const BS = String.fromCharCode(92); // backslash — keeps this file shell-safe
const p = (...segs: string[]) => segs.join(BS);

// labels escape backslashes in the emitted markdown (see escapeLinkLabel)
const mdFileLink = (label: string) => `[${label.replace(/\\/g, "\\\\")}](md-file:`;

describe("linkifyFilePaths — heading exemption", () => {
  it("ATX heading lines are never linkified, prose or inline code", () => {
    const heading = "## 五、" + p("D:", "data") + "（8.7GB）";
    expect(linkifyFilePaths(heading)).toBe(heading);

    const withCode = "### 见 `" + p("src", "App.tsx") + "`";
    expect(linkifyFilePaths(withCode)).toBe(withCode);
  });

  it("indented heading (up to 3 spaces) is exempt too", () => {
    const heading = "   ## " + p("D:", "data");
    expect(linkifyFilePaths(heading)).toBe(heading);
  });

  it("non-heading text right after a heading still linkifies", () => {
    const out = linkifyFilePaths("# Title\nsee " + p("D:", "soft", "run.bat"));
    expect(out).toContain(mdFileLink(p("D:", "soft", "run.bat")));
  });
});

describe("linkifyFilePaths — full-width CJK punctuation boundary", () => {
  it("full-width parens stay out of the link label and href", () => {
    const out = linkifyFilePaths(p("D:", "dump", "app.log") + "（回收站） 17.2GB");
    expect(out).toBe(mdFileLink(p("D:", "dump", "app.log")) + "D%3A%5Cdump%5Capp.log)" + "（回收站） 17.2GB");
  });

  it("full-width colon / comma / semicolon terminate a path", () => {
    const out = linkifyFilePaths("路径" + p("D:", "a", "b.txt") + "，后面是中文");
    expect(out).toContain(mdFileLink(p("D:", "a", "b.txt")));
    expect(out.endsWith("，后面是中文")).toBe(true);
  });

  it("ASCII parens still terminate a path (existing behavior)", () => {
    const out = linkifyFilePaths(p("D:", "data", "report.pdf") + "(8.7GB)");
    expect(out).toBe(mdFileLink(p("D:", "data", "report.pdf")) + "D%3A%5Cdata%5Creport.pdf)(8.7GB)");
  });
});

describe("linkifyFilePaths — directories stay plain text", () => {
  it("extension-less directories are never linkified (dead chips)", () => {
    const out = linkifyFilePaths(
      "看看 " + p("D:", "backup") + "、" + p("D:", "Ollama") + " 和 " + p("D:", "DATA284"),
    );
    expect(out).not.toContain("md-file:");
    expect(out).toContain(p("D:", "backup"));
  });

  it("dot-leading last segment is a hidden directory, not an extension", () => {
    const out = linkifyFilePaths("Maven 本地仓 " + p("D:", "soft", ".maven"));
    expect(out).not.toContain("md-file:");
  });

  it("directories inside inline code stay inline code", () => {
    const out = linkifyFilePaths("`" + p("D:", "Ollama") + "`");
    expect(out).toBe("`" + p("D:", "Ollama") + "`");
  });

  it("system dirs with dot-like names but unknown extensions stay plain", () => {
    const out = linkifyFilePaths(p("D:", "$RECYCLE.BIN") + " 17.2GB");
    expect(out).not.toContain("md-file:");
  });

  it("a directory path containing a file deeper down still links the whole path", () => {
    const out = linkifyFilePaths("入口 " + p("D:", "backup", "notes", "readme.md"));
    expect(out).toContain(mdFileLink(p("D:", "backup", "notes", "readme.md")));
  });
});

describe("linkifyFilePaths — regressions", () => {
  it("ordinary prose and table paths still linkify", () => {
    expect(linkifyFilePaths("打开 " + p("D:", "proj", "main.ts"))).toContain("md-file:");
    expect(linkifyFilePaths("| " + p("D:", "proj", "main.ts") + " | 1 GB |")).toContain("md-file:");
  });

  it("relative file path still linkifies", () => {
    expect(linkifyFilePaths("看 " + p("src", "App.tsx"))).toContain("md-file:");
  });

  it("multi-line input keeps sibling shortening across lines", () => {
    const a = p("D:", "repo", "packages", "alpha", "index.ts");
    const b = p("D:", "repo", "packages", "beta", "index.ts");
    const out = linkifyFilePaths(a + "\n" + b);
    expect(out).toContain("…/");
  });
});

describe("inline source locations", () => {
  it.each([
    ["src/Preview.tsx:29", "src/Preview.tsx", 29, undefined],
    ["src/Preview.tsx:29-42", "src/Preview.tsx", 29, 42],
    ["src/Preview.tsx#L29-L42", "src/Preview.tsx", 29, 42],
    ["md-file:src%2FPreview.tsx#L29", "src/Preview.tsx", 29, undefined],
    ["D:/工作区/预览.tsx:29:3", "D:/工作区/预览.tsx", 29, undefined],
    ["file:///D:/my%20project/preview.tsx#L29", "D:/my project/preview.tsx", 29, undefined],
    ["界面/预览%20组件.tsx:29", "界面/预览 组件.tsx", 29, undefined],
  ])("decodes %s into a path and source lines", (href, path, line, endLine) => {
    const target = decodeFileLinkTarget(href);
    expect(target?.path).toBe(path);
    expect(target?.line).toBe(line);
    expect(target?.endLine).toBe(endLine);
  });

  it("keeps external code links external", () => {
    expect(decodeFileLinkTarget("https://example.com/src/main.ts#L42")).toBeNull();
  });

  it("adds a file badge and localized line label without repeating the label in older replies", () => {
    const link = '<a class="md-file-link md-file-link--location" data-file-path="src/Preview.tsx" data-file-line="29">预览组件 (line 29)</a>';
    const rendered = enhanceMarkdownFileChips(link, (line) => `第 ${line} 行`);
    expect(rendered).toContain("rc-file-icon--ts");
    expect(rendered).toContain('<span class="md-file-name">预览组件</span>');
    expect(rendered).toContain('<span class="md-file-lines">(第 29 行)</span>');
    expect(rendered).not.toContain("line 29");
  });

  it("keeps unchecked file references inert without changing web links", () => {
    const file = '<a href="#" class="md-file-link md-file-link--location" data-file-path=".claude/docs/workflow.md" data-file-line="29">工作流</a>';
    const web = '<a href="https://example.com/workflow.md">在线文档</a>';
    const rendered = enhanceMarkdownFileChips(file + web, undefined, false);
    expect(rendered).toContain('class="md-file-reference md-file-link--location"');
    expect(rendered).toContain('data-file-path=".claude/docs/workflow.md" data-file-line="29"');
    expect(rendered).toContain("工作流");
    expect(rendered).not.toContain('href="#"');
    expect(rendered).toContain(web);
  });
});
