import { describe, expect, it, vi } from "vitest";

// renderMarkdownHtml pipes through DOMPurify, which needs a browser window.
// The suite runs in plain node — stub it as identity so the marked pipeline
// under test (link → file chip) still executes end to end.
vi.mock("dompurify", () => ({
  default: {
    sanitize: (html: string) => html,
    addHook: () => undefined,
  },
}));

import {
  computeMermaidDisplaySize,
  consolidatePipeTables,
  createDefaultRegistry,
  decodeFileLinkHref,
  decodeFileLinkLines,
  detectFlowLayout,
  enhanceMarkdownFileChips,
  enhanceMarkdownSections,
  enhanceMarkdownTables,
  fileIconKindFromPath,
  fileIconLabel,
  mermaidRenderCandidates,
  stripBackticksInsideQuotes,
  firstUrlLine,
  isVideoSrc,
  linkifyFilePaths,
  looksLikeArrowPill,
  looksLikeFlowCompare,
  looksLikeFlowText,
  looksLikeFilePath,
  looksLikeTextTree,
  normalizeAssistantAnswer,
  normalizeMermaidSvgForInline,
  parseCitationLang,
  parseFlowCompare,
  parseFlowSteps,
  prepareMarkdownDocument,
  removeBlankLinesInsideTables,
  renderMarkdownHtml,
  repairMarkdownForRender,
  resetRichIdSeq,
  safeExternalUrl,
  splitArrowChain,
  splitFlowInline,
  splitMarkdownSegments,
  unwrapProseMarkdownCodeFences,
  unwrapTableCodeFences,
} from "@laji/markdown-render";

describe("mermaid inline sizing", () => {
  it("strips fixed svg dimensions for css scaling", () => {
    const raw = '<svg width="800" height="1200" viewBox="0 0 800 1200"><rect /></svg>';
    const out = normalizeMermaidSvgForInline(raw);
    expect(out).not.toContain('width="800"');
    expect(out).not.toContain('height="1200"');
    expect(out).toContain("max-width:100%");
  });

  it("computeMermaidDisplaySize fits container without upscaling past it", () => {
    const size = computeMermaidDisplaySize(200, 600, 400);
    expect(size.width).toBe(400);
    expect(size.height).toBe(1200);
  });

  it("computeMermaidDisplaySize width-first fills chat width before height cap", () => {
    const wide = computeMermaidDisplaySize(1200, 320, 400, 360, "width-first");
    expect(wide.width).toBe(400);
    expect(wide.height).toBeCloseTo(320 * (400 / 1200), 1);
    const tall = computeMermaidDisplaySize(200, 900, 400, 360, "width-first");
    expect(tall.height).toBe(360);
    expect(tall.width).toBe(80);
  });

  it("computeMermaidDisplaySize fit-down shrinks wide diagrams but never upscales", () => {
    const wide = computeMermaidDisplaySize(900, 300, 400, 480, "fit-down");
    expect(wide.width).toBe(400);
    expect(wide.height).toBeCloseTo(300 * (400 / 900), 1);
    const small = computeMermaidDisplaySize(280, 120, 640, 480, "fit-down");
    expect(small.width).toBe(280);
    expect(small.height).toBe(120);
  });

  it("computeMermaidDisplaySize waits when container width is unknown", () => {
    const size = computeMermaidDisplaySize(200, 600, 0);
    expect(size.width).toBe(0);
    expect(size.height).toBeNull();
  });
});

describe("table fence fallback", () => {
  it("does not render ```text table fence as code block", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = [
      "| 环节 | 类 | 关键行为 |",
      "| --- | --- | --- |",
      "| 元数据 | OAuthMetadataService | PRM |",
      "",
      "```text",
      "| 注册 | OAuthRegistrationService | 静态 client_id |",
      "| 授权页 | OAuthAuthorizationService | PKCE |",
      "```",
    ].join("\n");
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs.some((s) => s.kind === "fence" && s.block?.kind === "code")).toBe(false);
  });
});

describe("rich-content segments", () => {
  it("splits inline image markdown into image block", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "![alt](https://example.com/a.png)";
    const segs = splitMarkdownSegments(md, registry, false);
    expect(
      segs.some(
        (s) =>
          s.kind === "text" &&
          s.parts.some((p) => p.kind === "rich" && p.block?.kind === "image"),
      ),
    ).toBe(true);
  });

  it("splits citation fence into citation block", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "```20:28:src/Foo.java\nreturn switch (x) {\n```";
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") {
      expect(segs[0].block?.kind).toBe("citation");
      if (segs[0].block?.kind === "citation") {
        expect(segs[0].block.filePath).toBe("src/Foo.java");
        expect(segs[0].block.startLine).toBe(20);
        expect(segs[0].block.endLine).toBe(28);
      }
    }
  });

  it("splits flow fence into flow block", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "```flow\n① 发起连接\n→ Keycloak 登录\n```";
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("flow");
  });

  it("auto-detects plain text fence as flow block when body looks like a diagram", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = [
      "```",
      "WorkBuddy 带来 S0",
      "↓",
      "① 选租户 → Router sign → ctx ← 与 KC 无交互",
      "→ 跳 KC：redirect_uri=mcpAuth.html?state=ctx",
      "```",
    ].join("\n");
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("flow");
  });

  it("downgrades incomplete mermaid while streaming", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "```mermaid\ngraph TD\nA-->B";
    const segs = splitMarkdownSegments(md, registry, true);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("code");
  });
});

describe("file-icon-kind", () => {
  it("maps java path to J badge", () => {
    expect(fileIconKindFromPath("src/Foo.java")).toBe("java");
    expect(fileIconLabel("java")).toBe("J");
  });
});

describe("repair-markdown", () => {
  it("removes blank lines inside GFM tables", () => {
    const raw = [
      "| 项 | 值 |",
      "| --- | --- |",
      "| A | 1 |",
      "",
      "| B | **换 token** |",
    ].join("\n");
    const fixed = removeBlankLinesInsideTables(raw);
    expect(fixed).not.toMatch(/\|\s*A[\s\S]*\n\n\|\s*B/);
    expect(fixed).toContain("| B | **换 token** |");
  });

  it("unwraps loose fences that swallow markdown tables and nested ```flow", () => {
    const raw = [
      "**结论**",
      "- mcp-router 是入口",
      "",
      "```",
      "**谁是谁**",
      "",
      "| 角色 | mcp-router | recloud-one-mcp |",
      "| --- | --- | --- |",
      "| 端口 | 8888 | 8080 |",
      "",
      "**主流程**",
      "",
      "```flow",
      "一图流（连接一次要走的链路）",
      "① 客户端配置 url",
      "↓",
      "② OAuth",
      "```",
      "```",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).not.toMatch(/^```\n\*\*谁是谁/m);
    expect(fixed).toContain("**谁是谁**");
    expect(fixed).toContain("| mcp-router |");
    expect(fixed).toMatch(/\*\*主流程\*\*\n\n```flow/);
    resetRichIdSeq();
    const segs = splitMarkdownSegments(fixed, createDefaultRegistry(), false);
    const kinds = segs.map((s) => (s.kind === "fence" ? s.block?.kind ?? s.lang : "text"));
    expect(kinds).toContain("flow");
    expect(kinds).not.toContain("code");
  });

  it("keeps a closed empty-lang fence when a rich fence follows it", () => {
    const raw = [
      "证据：",
      "",
      "```",
      ".messages[65]: You have uploaded an unsupported image.",
      "error type=invalid_request_error",
      "```",
      "",
      "## 为什么会无限复现",
      "",
      "```flow",
      "svg 被 classify 判成 Image{image/svg+xml}",
      "  → 落库 run_messages",
      "```",
      "",
      "原本唯一的降级是 `media_strip.rs`。",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed.match(/```/g)).toHaveLength(4);
    expect(fixed).toContain("```\n.messages[65]");
    resetRichIdSeq();
    const segs = splitMarkdownSegments(fixed, createDefaultRegistry(), false);
    const kinds = segs.map((s) => (s.kind === "fence" ? s.block?.kind ?? s.lang : "text"));
    expect(kinds).toEqual(["text", "code", "text", "flow", "text"]);
    expect(fixed).toContain(
      [
        "```",
        ".messages[65]: You have uploaded an unsupported image.",
        "error type=invalid_request_error",
        "```",
      ].join("\n"),
    );
  });

  it("still unwraps an empty-lang fence left open at the end of the message", () => {
    const raw = [
      "对比：",
      "",
      "```",
      "| 维度 | 旧 | 新 |",
      "| --- | --- | --- |",
      "**这表没写结尾围栏，流式截断到一半**",
    ].join("\n");
    const fixed = unwrapProseMarkdownCodeFences(raw);
    expect(fixed).not.toContain("```");
    expect(fixed).toContain("| 维度 | 旧 | 新 |");
  });

  it("unwraps code fences that contain only table rows", () => {
    const raw = [
      "| 维度 | 你们 | 市面 |",
      "| --- | --- | --- |",
      "| 角色 | router | 外部 |",
      "```",
      "| 换 token | **直连** | OAuth |",
      "| 多租户 | 有 | 无 |",
      "```",
    ].join("\n");
    const fixed = unwrapTableCodeFences(raw);
    expect(fixed).not.toContain("```");
    expect(fixed).toContain("**直连**");
    expect(fixed).toContain("| 换 token |");
  });

  it("collapses extra blank lines before fences and repairs stray fence titles", () => {
    const raw = [
      "### 12. 代码引用格式",
      "",
      "",
      "",
      "```12:20:main.rs",
      'fn main() { println!("hi"); }',
      "```",
      "",
      "13. ```diff",
      "",
      "```diff",
      "- old",
      "+ new",
      "```",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).toMatch(/### 12\. 代码引用格式\n\n```12:20/);
    expect(fixed).not.toMatch(/\n{4,}```12:20/);
    expect(fixed).toContain("### 13. diff");
    expect(fixed).not.toContain("13. ```diff");
  });

  it("strips fence markers from bold numbered titles and preserves title-to-body blank lines", () => {
    const raw = [
      "**4. 对比条**",
      "",
      "",
      "```flow",
      "- 旧：a",
      "+ 新：b",
      "```",
      "",
      "**6. ```mermaid flowchart LR + subgraph**",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "**8. 两列对比表**",
      "",
      "| 维度 | A | B |",
      "| --- | --- | --- |",
      "| x | 1 | 2 |",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).toContain("**4. 对比条**");
    expect(fixed).toMatch(/\*\*4\. 对比条\*\*\n\n```flow/);
    expect(fixed).toMatch(/\*\*8\.[^\n]+\n\n\|/);
    expect(fixed).toContain("**6. mermaid flowchart LR + subgraph**");
    expect(fixed).not.toMatch(/\*\*6\.[^\n]*```/);
    expect(fixed).toMatch(/\*\*6\.[^\n]+\n\n```mermaid/);
  });

  it("wraps numbered section titles for compact spacing", () => {
    const html = enhanceMarkdownSections(
      "<h1>11. bash</h1><h2>12. 代码引用格式</h2><h3>13. ```diff</h3><p><strong>14. text</strong></p>",
    );
    expect(html).toContain("md-section-head--numbered");
    expect(html).toContain("12. 代码引用格式");
    expect(html).toContain("13. diff");
    expect(html).toContain("14. text");
    expect(html).not.toMatch(/<h[1-4]>1[1-4]\./);
    expect(html).not.toContain("```");
  });

  it("keeps blank paragraphs after numbered section heads in html", () => {
    const html = enhanceMarkdownSections(
      '<p><strong>5. 决策树</strong></p><p> </p>',
    );
    expect(html).toContain("5. 决策树");
    expect(html).toMatch(/<p>\s*<\/p>/);
  });

  it("ensureTitleBodyBlankLine inserts one blank line before list or fence", () => {
    const raw = "**结论**\n- one\n\n**一图流**\n```flow\nx\n```";
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).toMatch(/\*\*结论\*\*\n\n- one/);
    expect(fixed).toMatch(/\*\*一图流\*\*\n\n```flow/);
  });

  it("collapseExcessiveBlankLines keeps two blank lines between sections", () => {
    const raw = "**1. 结论**\n\n\n**结论**\n- a\n\n\n**2. 操作步骤**\n\n```flow\nx\n```";
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).toMatch(/\*\*1\. 结论\*\*\n\n\n\*\*结论\*\*/);
    expect(fixed).toMatch(/- a\n\n\n\*\*2\. 操作步骤\*\*/);
    expect(fixed).toMatch(/\*\*2\. 操作步骤\*\*\n\n```flow/);
    expect(fixed).not.toMatch(/\n{4,}/);
    const sections = "**结论**\n- one\n\n\n**一图流**\n\n```flow\nx\n```";
    const spaced = repairMarkdownForRender(sections);
    expect(spaced).toMatch(/- one\n\n\n\*\*一图流\*\*/);
    expect(spaced).toMatch(/\*\*一图流\*\*\n\n```flow/);
  });

  it("joins rows missing trailing pipe and blank line after first data row", () => {
    const raw = [
      "| 环节 | 类 | 关键行为 |",
      "| --- | --- | --- |",
      "| 元数据 | OAuthMetadataService | Declares issuer |",
      "",
      "| 注册 | OAuthRegistrationService | 静态 client_id",
      "| 授权页 | OAuthAuthorizationService | 强制 PKCE |",
      "| 透传 | McpProxyApplicationService | 剥离 authorization |",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).not.toMatch(/\n\n\|\s*注册/);
    expect(fixed).toContain("| 注册 | OAuthRegistrationService | 静态 client_id |");
    expect(fixed).toContain("| 透传 | McpProxyApplicationService |");
    expect(consolidatePipeTables(fixed).split("\n").filter((l) => l.trim().startsWith("|"))).toHaveLength(6);
  });

  it("unwraps table fenced after first row with blank line (split-table artefact)", () => {
    const raw = [
      "| 环节 | 类 | 关键行为 |",
      "| --- | --- | --- |",
      "| 元数据 | McpMetadataApplicationService | PRM → authorization_servers |",
      "",
      "```",
      "| 注册 | OAuthRegistrationService | 静态 client_id |",
      "| 授权页 | OAuthAuthorizationService | 强制 PKCE |",
      "```",
      "",
      "### 1.4 认证加载的 4 个设计特征",
    ].join("\n");
    const fixed = repairMarkdownForRender(raw);
    expect(fixed).not.toContain("```");
    expect(fixed).toContain("| 注册 | OAuthRegistrationService |");
    expect(fixed).toContain("### 1.4");
  });

  it("renders split-table MCP answer as one md-table (not code block)", () => {
    const raw = [
      "**1.3 关键类职责表**",
      "",
      "| 环节 | 类 | 关键行为 |",
      "| --- | --- | --- |",
      "| 元数据 | McpMetadataApplicationService | PRM / OAuth metadata |",
      "",
      "```markdown",
      "| 注册 | OAuthRegistrationService | 合并 redirect_uris |",
      "| 授权页 | OAuthAuthorizationService | 强制 PKCE |",
      "| 透传 | McpProxyApplicationService | 剥离 authorization |",
      "```",
      "",
      "### 1.4 认证加载的 4 个设计特征",
      "1. **IdP 与 AS 分离**",
    ].join("\n");
    const md = repairMarkdownForRender(raw);
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs.some((s) => s.kind === "fence" && s.block?.kind === "code")).toBe(false);
    const text = segs
      .filter((s) => s.kind === "text")
      .flatMap((s) => (s.kind === "text" ? s.parts : []))
      .filter((p) => p.kind === "markdown")
      .map((p) => p.text)
      .join("\n");
    expect(text).toContain("| 元数据 | McpMetadataApplicationService |");
    expect(text).toContain("| 注册 | OAuthRegistrationService |");
    expect(text).toContain("| 透传 | McpProxyApplicationService |");
    expect(text).toContain("### 1.4 认证加载的 4 个设计特征");
    expect(text.indexOf("| 元数据 |")).toBeLessThan(text.indexOf("| 注册 |"));
    expect(text.indexOf("| 透传 |")).toBeLessThan(text.indexOf("### 1.4"));
  });

  it("keeps streaming table rows out of code fence segments", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = repairMarkdownForRender(
      [
        "| 项 | 值 |",
        "| --- | --- |",
        "| A | 1 |",
        "```",
        "| B | **换 token** |",
      ].join("\n"),
      { streaming: true },
    );
    const segs = splitMarkdownSegments(md, registry, true);
    expect(segs.some((s) => s.kind === "fence" && s.block?.kind === "code")).toBe(false);
    const joined = segs
      .map((s) => {
        if (s.kind === "text") return s.parts.filter((p) => p.kind === "markdown").map((p) => p.text).join("");
        if (s.kind === "fence") return s.text;
        return "";
      })
      .join("\n");
    expect(joined).toContain("| B | **换 token** |");
  });

  it("keeps unclosed flow fence as flow while streaming", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "```flow\n① 第一步\n↓\n② 第二步";
    const segs = splitMarkdownSegments(md, registry, true);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("flow");
  });
});

describe("normalize-assistant-answer", () => {
  it("wraps plain ①② flow after 操作步骤 without fence", () => {
    const raw = [
      "**结论**",
      "- 需要手动注册 MCP",
      "",
      "**操作步骤**",
      "在 Laji 客户端里注册 serviceone",
      "① 打开 + 菜单",
      "↓",
      "② MCP / 连接器 → 新增",
      "  名称 serviceone",
      "↓",
      "③ 保存并启用 ← 客户端会连接",
    ].join("\n");
    const normalized = normalizeAssistantAnswer(raw);
    expect(normalized).toContain("```flow");
    expect(normalized).toContain("① 打开 + 菜单");
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const segs = splitMarkdownSegments(normalized, registry, false);
    const flowSeg = segs.find((s) => s.kind === "fence" && s.block?.kind === "flow");
    expect(flowSeg).toBeTruthy();
  });

  it("does not wrap normal prose paragraphs", () => {
    const raw = "This is a normal answer without numbered flow steps.";
    expect(normalizeAssistantAnswer(raw)).toBe(raw);
  });

  it("wraps orphan-numbered 一图流 and stops before **转发细节**", () => {
    const raw = [
      "一图流（从客户端发现到工具调用）",
      "①",
      "客户端配置 url = https://host/mcp/serviceone（type=streamableHttp）",
      "②",
      "首次调用 → Router 返回 401",
      "→",
      "客户端读 authorization server 元数据 + POST /oauth/register",
      "",
      "**转发细节（HttpMcpBackendGateway）**",
      "- 用 JDK HttpClient，强制 HTTP/1.1",
    ].join("\n");
    const normalized = normalizeAssistantAnswer(raw);
    expect(normalized).toMatch(/```flow[\s\S]*①[\s\S]*POST \/oauth\/register[\s\S]*```/);
    expect(normalized).toContain("**转发细节（HttpMcpBackendGateway）**");
    expect(normalized.indexOf("```")).toBeLessThan(normalized.indexOf("**转发细节"));
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const segs = splitMarkdownSegments(normalized, registry, false);
    const flowSeg = segs.find((s) => s.kind === "fence" && s.block?.kind === "flow");
    expect(flowSeg).toBeTruthy();
    if (flowSeg?.kind === "fence") {
      expect(flowSeg.block?.kind).toBe("flow");
      expect(flowSeg.text).toContain("①");
      expect(flowSeg.text).not.toContain("JDK HttpClient");
    }
  });
});

describe("prepareMarkdownDocument", () => {
  it("normalizes flow steps for answer profile but not interim", () => {
    resetRichIdSeq();
    const raw = [
      "**操作步骤**",
      "① 打开菜单",
      "↓",
      "② 保存",
    ].join("\n");

    const answerDoc = prepareMarkdownDocument(raw, { profile: "answer", streaming: false });
    const interimDoc = prepareMarkdownDocument(raw, { profile: "interim", streaming: false });

    expect(answerDoc.profile).toBe("answer");
    expect(interimDoc.profile).toBe("interim");
    expect(answerDoc.copyText).toBe(raw);

    const answerHasFlow = answerDoc.segments.some(
      (s) => s.kind === "fence" && s.block?.kind === "flow",
    );
    const interimHasFlow = interimDoc.segments.some(
      (s) => s.kind === "fence" && s.block?.kind === "flow",
    );

    expect(answerHasFlow).toBe(true);
    expect(interimHasFlow).toBe(false);
  });

  it("streaming false closes fences that streaming true leaves open", () => {
    resetRichIdSeq();
    const raw = "```mermaid\ngraph TD\n  A-->B\n";
    const live = prepareMarkdownDocument(raw, { profile: "interim", streaming: true });
    const final = prepareMarkdownDocument(raw, { profile: "interim", streaming: false });
    const liveFence = live.segments.find((s) => s.kind === "fence");
    const finalFence = final.segments.find((s) => s.kind === "fence");
    expect(liveFence?.kind).toBe("fence");
    if (liveFence?.kind === "fence") expect(liveFence.closed).toBe(false);
    expect(finalFence?.kind).toBe("fence");
    if (finalFence?.kind === "fence") {
      expect(finalFence.closed).toBe(true);
      expect(finalFence.block?.kind).toBe("mermaid");
    }
  });
});

describe("stripMidRunReportSkeleton", () => {
  it("removes leading 结论 bullet block from thought/interim prose", async () => {
    const { stripMidRunReportSkeleton } = await import("@laji/markdown-render");
    const raw =
      "**结论**\n- 这是一个简单的多步文件操作任务\n- 我先建任务清单\n\n接下来执行。";
    expect(stripMidRunReportSkeleton(raw)).toBe("接下来执行。");
  });
});

describe("enhance-markdown-sections", () => {
  it("wraps 结论 bullet list in callout card", () => {
    const html = enhanceMarkdownSections(
      "<p><strong>结论</strong></p><ul><li>需要手动注册</li><li>建议新开会话</li></ul>",
    );
    expect(html).toContain('class="md-conclusion"');
    expect(html).toContain('class="md-conclusion-label"');
    expect(html).toContain("需要手动注册");
  });

  it("styles 操作步骤 as section head", () => {
    const html = enhanceMarkdownSections("<p><strong>操作步骤</strong></p><p>next</p>");
    expect(html).toContain('class="md-section-head"');
    expect(html).toContain('class="md-section-title"');
    expect(html).not.toContain("<p><strong>操作步骤</strong></p>");
  });

  it("normalizes MCP-style answer into flow fence plus section head html", () => {
    const md = normalizeAssistantAnswer(
      [
        "**结论**",
        "- 本会话无法代你点 UI 添加 MCP",
        "- 注册后建议新开会话",
        "",
        "**操作步骤**",
        "在 Laji 客户端里注册 serviceone",
        "① 打开输入框左侧 + 菜单",
        "↓",
        "② MCP / 连接器 → 新增",
        "  地址 http://127.0.0.1:8888/mcp/serviceone",
        "↓",
        "③ 保存并启用 ← 客户端会立刻尝试连接",
      ].join("\n"),
    );
    expect(md).toContain("```flow");
    const html = enhanceMarkdownSections(
      "<p><strong>结论</strong></p><ul><li>本会话无法代你点 UI 添加 MCP</li><li>注册后建议新开会话</li></ul>" +
        "<p><strong>操作步骤</strong></p>",
    );
    expect(html).toContain("md-conclusion");
    expect(html).toContain("md-section-head");
  });
});

describe("enhance-markdown-tables", () => {
  it("wraps table and adds kv modifier for two columns", () => {
    const html = enhanceMarkdownTables(
      "<table><thead><tr><th>项</th><th>值</th></tr></thead><tbody><tr><td>实体</td><td>x</td></tr></tbody></table>",
    );
    expect(html).toContain('class="md-table md-table--kv"');
    expect(html).toContain("md-table-wrap");
  });

  it("uses compare modifier when first column is 在哪", () => {
    const html = enhanceMarkdownTables(
      "<table><thead><tr><th>在哪</th><th>A</th><th>B</th></tr></thead><tbody><tr><td>谁生成</td><td>x</td><td>y</td></tr></tbody></table>",
    );
    expect(html).toContain('class="md-table md-table--compare"');
  });

  it("switches kv to fluid when the key column holds file chips — nowrap would ghost over the value column", () => {
    const html = enhanceMarkdownTables(
      '<table><thead><tr><th>文件</th><th>改动</th></tr></thead><tbody><tr><td><a class="md-file-link" href="#"><code>packages/laji-client-core/src/share/toolDisplay.ts</code></a></td><td>新增 toolLabelKey()</td></tr></tbody></table>',
    );
    expect(html).toContain('class="md-table md-table--kv-fluid"');
  });

  it("switches kv to fluid when a key cell is a long sentence", () => {
    const html = enhanceMarkdownTables(
      "<table><thead><tr><th>项</th><th>值</th></tr></thead><tbody><tr><td>这一条键名写得特别长，早就远远超过了 kv 首列 nowrap 布局的安全字符界限，必须退到可换行的 fluid 变体上</td><td>x</td></tr></tbody></table>",
    );
    expect(html).toContain("md-table--kv-fluid");
  });

  it("keeps plain kv for short keys", () => {
    const html = enhanceMarkdownTables(
      "<table><thead><tr><th>项</th><th>值</th></tr></thead><tbody><tr><td>实体名</td><td>x</td></tr></tbody></table>",
    );
    expect(html).toContain('class="md-table md-table--kv"');
    expect(html).not.toContain("kv-fluid");
  });
});

describe("parse-flow", () => {
  it("merges orphan ① / → onto the next body line", () => {
    const md = [
      "一图流（从客户端发现到工具调用）",
      "①",
      "客户端配置 url = https://host/mcp/serviceone（type=streamableHttp）",
      "②",
      "首次调用 → Router 返回 401 + /.well-known/oauth-protected-resource/mcp/{serverCode}",
      "→",
      "客户端读 authorization server 元数据 + POST /oauth/register（上报 redirect_uri）",
      "③",
      "浏览器打开 GET /oauth/authorize?client_id=crm",
      "→",
      "Router 渲染「输入企业编码」页（authorize.html）",
    ].join("\n");
    expect(parseFlowSteps(md)).toEqual([
      { type: "title", body: "一图流（从客户端发现到工具调用）" },
      { type: "step", marker: "①", body: "客户端配置 url = https://host/mcp/serviceone（type=streamableHttp）" },
      {
        type: "step",
        marker: "②",
        body: "首次调用 → Router 返回 401 + /.well-known/oauth-protected-resource/mcp/{serverCode}",
      },
      { type: "step", marker: "→", body: "客户端读 authorization server 元数据 + POST /oauth/register（上报 redirect_uri）" },
      { type: "step", marker: "③", body: "浏览器打开 GET /oauth/authorize?client_id=crm" },
      { type: "step", marker: "→", body: "Router 渲染「输入企业编码」页（authorize.html）" },
    ]);
  });

  it("parses title, numbered steps, hints, and URL continuation", () => {
    const md = [
      "WorkBuddy 发起连接",
      "① Router /oauth/authorize ← 填企业编码",
      "→ Keycloak 登录",
      "  http://127.0.0.1:8787/callback?code=abc",
    ].join("\n");
    expect(parseFlowSteps(md)).toEqual([
      { type: "title", body: "WorkBuddy 发起连接" },
      { type: "step", marker: "①", body: "Router /oauth/authorize", hint: "← 填企业编码" },
      { type: "step", marker: "→", body: "Keycloak 登录" },
      { type: "continue", body: "http://127.0.0.1:8787/callback?code=abc" },
    ]);
  });

  it("splits URLs into inline code parts", () => {
    const parts = splitFlowInline("打开 http://127.0.0.1:8080/oauth/authorize 继续");
    expect(parts.some((p) => p.kind === "code" && p.value.includes("127.0.0.1"))).toBe(true);
  });

  it("parses ↓ separators and <- hints", () => {
    const md = ["一图流", "WorkBuddy 带来 S0", "↓", "→ Router sign <- 本地", "↓", "→ KC 登录"].join("\n");
    expect(parseFlowSteps(md)).toEqual([
      { type: "title", body: "一图流" },
      { type: "step", body: "WorkBuddy 带来 S0" },
      { type: "separator" },
      { type: "step", marker: "→", body: "Router sign", hint: "<- 本地" },
      { type: "separator" },
      { type: "step", marker: "→", body: "KC 登录" },
    ]);
  });

  it("detects flow-like plain text", () => {
    expect(
      looksLikeFlowText("① A → B\n→ C ← hint"),
    ).toBe(true);
    expect(looksLikeFlowText("print('hello')")).toBe(false);
  });

  it("detects arrow pill and compare layouts", () => {
    expect(looksLikeArrowPill("UI → API → Store → Domain → 契约")).toBe(true);
    expect(detectFlowLayout("UI → API → Store")).toBe("pill");
    expect(looksLikeFlowCompare("- UI → DB\n+ UI → API → Store → DB")).toBe(true);
    expect(parseFlowCompare("- UI → DB\n+ UI → API → Store")).toEqual({
      oldLines: ["UI → DB"],
      newLines: ["UI → API → Store"],
    });
    expect(splitArrowChain("UI → API → Store")).toEqual(["UI", "API", "Store"]);
  });

  it("routes text tree to code block, not flow", () => {
    expect(looksLikeTextTree("改什么？\n├─ bugfix → 编码\n└─ 跨层 → spec")).toBe(true);
    expect(looksLikeFlowText("改什么？\n├─ bugfix → 编码\n└─ 跨层 → spec")).toBe(false);
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "```\n改什么？\n├─ 单文件 bugfix\n└─ 跨层 spec\n```";
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("code");
  });
});

describe("parse-citation", () => {
  it("parses startLine:endLine:filepath lang tag", () => {
    expect(parseCitationLang("20:28:src/Foo.java")).toEqual({
      startLine: 20,
      endLine: 28,
      filePath: "src/Foo.java",
    });
    expect(parseCitationLang("rust")).toBeNull();
  });
});

describe("linkify-paths", () => {
  it("linkifies bare file paths in markdown text", () => {
    const html = linkifyFilePaths("see src/Foo.java and done");
    expect(html).toContain("[src/Foo.java](md-file:src%2FFoo.java)");
  });

  it("decodeFileLinkHref round-trips", () => {
    expect(decodeFileLinkHref("md-file:src/Foo.java")).toBe("src/Foo.java");
  });

  it("looksLikeFilePath detects posix and windows paths", () => {
    expect(looksLikeFilePath("src/Foo.java")).toBe(true);
    expect(looksLikeFilePath("C:\\repo\\Foo.java")).toBe(true);
    expect(looksLikeFilePath("hello")).toBe(false);
  });

  it("linkifies a file path written as inline code", () => {
    expect(linkifyFilePaths("改 `docs/prototypes/index.html` 就行")).toBe(
      "改 [docs/prototypes/index.html](md-file:docs%2Fprototypes%2Findex.html) 就行",
    );
  });

  it("escapes windows separators so the chip label stays intact", () => {
    expect(linkifyFilePaths("跑 `D:\\soft\\.jdks\\bin\\java.exe`")).toBe(
      "跑 [D:\\\\soft\\\\.jdks\\\\bin\\\\java.exe](md-file:D%3A%5Csoft%5C.jdks%5Cbin%5Cjava.exe)",
    );
  });

  it("leaves inline code that is not a path alone", () => {
    const text = "跑 `npm run build`、`Math.max`、`overflow: clip`、`display:flow-root`";
    expect(linkifyFilePaths(text)).toBe(text);
  });

  it("collapses sibling paths to one shared depth and keeps the full path in the title", () => {
    const html = linkifyFilePaths(
      "主页面 `docs/prototypes/overlay/dialog-toast.html`，索引 `docs/prototypes/overlay/index.html`，还有 `docs/prototypes/index.html`",
    );
    expect(html).toContain(
      "[…/overlay/dialog-toast.html](md-file:docs%2Fprototypes%2Foverlay%2Fdialog-toast.html \"docs/prototypes/overlay/dialog-toast.html\")",
    );
    expect(html).toContain(
      "[…/prototypes/index.html](md-file:docs%2Fprototypes%2Findex.html \"docs/prototypes/index.html\")",
    );
  });

  it("does not shorten a path whose neighbours are unrelated", () => {
    expect(linkifyFilePaths("改 `App.tsx`，参考 Nerve-agent/Laji/docs/prototypes/index.html")).toBe(
      "改 [App.tsx](md-file:App.tsx)，参考 [Nerve-agent/Laji/docs/prototypes/index.html](md-file:Nerve-agent%2FLaji%2Fdocs%2Fprototypes%2Findex.html)",
    );
  });

  it("keeps the line reference of inline code and shortens only the path", () => {
    expect(linkifyFilePaths("改 `packages/laji-ui/src/i18n/zh-CN.ts:521-539`")).toBe(
      "改 [packages/laji-ui/src/i18n/zh-CN.ts:521-539](md-file:packages%2Flaji-ui%2Fsrc%2Fi18n%2Fzh-CN.ts#L521-L539 \"packages/laji-ui/src/i18n/zh-CN.ts\")",
    );
  });

  it("attaches a single line reference from prose", () => {
    expect(linkifyFilePaths("看 packages/laji-ui/src/components/ToolCard.tsx:48 就行")).toBe(
      "看 [packages/laji-ui/src/components/ToolCard.tsx:48](md-file:packages%2Flaji-ui%2Fsrc%2Fcomponents%2FToolCard.tsx#L48 \"packages/laji-ui/src/components/ToolCard.tsx\") 就行",
    );
  });

  it("strips the line range when decoding a target", () => {
    expect(decodeFileLinkHref("md-file:src/Foo.ts#L12-L34")).toBe("src/Foo.ts");
    expect(decodeFileLinkLines("md-file:src/Foo.ts#L12-L34")).toEqual({ line: 12, endLine: 34 });
    expect(decodeFileLinkLines("md-file:src/Foo.ts#L12")).toEqual({ line: 12 });
    expect(decodeFileLinkLines("md-file:src/Foo.ts")).toEqual({});
  });

  it("does not read times or ratios as line references", () => {
    expect(linkifyFilePaths("会议 12:30 开始，比例 3:1 不变")).toBe("会议 12:30 开始，比例 3:1 不变");
    expect(linkifyFilePaths("`src/a.ts:0` 不是合法行号")).toBe("`src/a.ts:0` 不是合法行号");
  });

  it("emits line attributes on the rendered chip", () => {
    const html = renderMarkdownHtml("改 `packages/laji-ui/src/i18n/zh-CN.ts:521-539`", "复制");
    expect(html).toContain('data-file-path="packages/laji-ui/src/i18n/zh-CN.ts"');
    expect(html).toContain('data-file-line="521"');
    expect(html).toContain('data-file-end-line="539"');
  });
});

describe("resolve-media", () => {
  it("detects video src extensions", () => {
    expect(isVideoSrc("clip.mp4")).toBe(true);
    expect(isVideoSrc("photo.png")).toBe(false);
  });

  it("extracts first non-empty non-comment line", () => {
    expect(firstUrlLine("# title\n\nhttps://x.test/a\nline3")).toBe("https://x.test/a");
    expect(firstUrlLine("  \nline1\nline2")).toBe("line1");
  });

  it("safeExternalUrl allows http(s) only", () => {
    expect(safeExternalUrl("https://ok.test")).toBe("https://ok.test/");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("enhance-markdown-file-chips", () => {
  const chip = (label: string, path = "docs/prototypes/overlay/dialog-toast.html") =>
    `<a href="#" class="md-file-link" data-file-path="${path}" title="${path}">${label}</a>`;

  it("splits a shortened label into dim directory + bold file name", () => {
    const html = enhanceMarkdownFileChips(chip("…/overlay/dialog-toast.html"));
    expect(html).toContain('<span class="md-file-icon rc-file-icon rc-file-icon--html" aria-hidden="true">&lt;&gt;</span>');
    expect(html).toContain('<span class="md-file-dir">…/overlay/</span>');
    expect(html).toContain('<span class="md-file-name">dialog-toast.html</span>');
    expect(html).toContain('data-file-path="docs/prototypes/overlay/dialog-toast.html"');
    expect(html).toContain('title="docs/prototypes/overlay/dialog-toast.html"');
  });

  it("keeps a bare file name whole", () => {
    const html = enhanceMarkdownFileChips(chip("App.tsx", "App.tsx"));
    expect(html).toBe(
      '<a href="#" class="md-file-link" data-file-path="App.tsx" title="App.tsx">' +
        '<span class="md-file-icon rc-file-icon rc-file-icon--ts" aria-hidden="true">Ts</span>' +
        '<span class="md-file-name">App.tsx</span></a>',
    );
  });

  it("takes the badge from data-file-path, so a shortened tail keeps its type", () => {
    const html = enhanceMarkdownFileChips(chip("…/linkify-paths.ts", "src/legacy/linkify-paths.ts"));
    expect(html).toContain('rc-file-icon--ts');
    expect(html).toContain('<span class="md-file-dir">…/</span>');
    expect(html).toContain('<span class="md-file-name">linkify-paths.ts</span>');
  });

  it("unwraps a code-span label instead of leaving the chip unstyled", () => {
    const html = enhanceMarkdownFileChips(chip("<code>src/App.tsx</code>", "src/App.tsx"));
    expect(html).toContain('rc-file-icon--ts');
    expect(html).toContain('<span class="md-file-name">App.tsx</span>');
    expect(html).not.toContain('<code>');
  });

  it("collapses doubled windows separators so the chip shows a real path", () => {
    const html = enhanceMarkdownFileChips(chip("D:\\\\soft\\\\.jdks\\\\bin\\\\java.exe", "D:\\soft\\.jdks\\bin\\java.exe"));
    expect(html).toContain('<span class="md-file-dir">D:\\soft\\.jdks\\bin\\</span>');
    expect(html).toContain('<span class="md-file-name">java.exe</span>');
    expect(html).toContain('rc-file-icon--exe');
    expect(html).not.toContain("\\\\");
  });

  it("leaves non-file anchors, rich labels and plain text alone", () => {
    const external = '<a href="https://ok.test" class="md-external-link">文档</a>';
    const rich = chip("<strong>已改</strong>：a.html");
    const text = "普通段落没有链接";
    expect(enhanceMarkdownFileChips(external)).toBe(external);
    expect(enhanceMarkdownFileChips(rich)).toBe(rich);
    expect(enhanceMarkdownFileChips(text)).toBe(text);
  });
});

describe("repair-mermaid-source", () => {
  // The exact diagram from run 417d2e2f: a backtick pair inside a quoted label
  // (markdown-string syntax) combined with `<br/>` is a mermaid lexical error.
  const INCIDENT = [
    "flowchart LR",
    '    subgraph W["写入端"]',
    '        T["builtin:remember / correct / forget"] --> G["写入门控<br/>长度·secret·来源开关"]',
    '        E["Run 终态 extract"] --> G',
    '        D["Run 终态 session digest<br/>+ commit_session_episode"] --> S2[("workspace_session_summaries<br/>+ mens0 episodes")]',
    '        G -->|去重·冲突·配额| S1[("MemoryEntry<br/>SQLite / mens0")]',
    '        S1 -.->|export_markdown| MD["`.laji/memory.md`<br/>只读视图"]',
    "    end",
    '    subgraph R["Run 开始（L0 注入）"]',
    '        S1 --> P["plan_injection<br/>pinned + recall + tentative"]',
    '        S2 --> H["# Recent workspace sessions<br/>仅新 session 首轮"]',
    '        P --> L0["formatted_memory"]',
    "        H --> L0",
    '        L0 --> M["模型 context"]',
    "    end",
  ].join("\n");

  it("strips backticks inside quoted labels, leaving the rest untouched", () => {
    expect(stripBackticksInsideQuotes('MD["`.laji/memory.md`<br/>只读视图"]')).toBe(
      'MD[".laji/memory.md<br/>只读视图"]',
    );
  });

  it("repairs the incident diagram by removing only the backticks", () => {
    const [original, repaired] = mermaidRenderCandidates(INCIDENT);
    expect(original).toBe(INCIDENT);
    expect(repaired).not.toBe(INCIDENT);
    expect(repaired?.includes("`")).toBe(false);
    expect(repaired).toContain('MD[".laji/memory.md<br/>只读视图"]');
    // Nothing else changed
    expect(repaired?.replace(/`/g, "")).toBe(INCIDENT.replace(/`/g, ""));
  });

  it("returns a single candidate when the source has no backticks", () => {
    const src = 'flowchart LR\n  A["plain"] --> B';
    expect(mermaidRenderCandidates(src)).toEqual([src]);
  });

  it("keeps backticks outside quoted strings (fenced blocks etc.)", () => {
    const src = 'flowchart LR\n  A["x"] --> B';
    expect(stripBackticksInsideQuotes(src)).toBe(src);
  });

  it("strips backticks in edge labels too", () => {
    expect(stripBackticksInsideQuotes('A -->|"`code`"| B')).toBe('A -->|"code"| B');
  });
});
