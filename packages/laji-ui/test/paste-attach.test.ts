import { describe, expect, it } from "vitest";

import { buildAttachmentClipboard, imageFileNamesFromHtml, pastedWorkspaceAttachmentPaths, readAttachmentClipboard, stripImageAltLines, workspaceAttachmentPath } from "../src/paste-attach";

const YUQUE_IMAGE =
  "https://cdn.nlark.com/yuque/0/2022/png/285292/1623318234328-058ed9d8-161e-4bf5-bdc5-a973cce6ec5d.png";

describe("stripImageAltLines", () => {
  it("drops the remote image filename line a doc paste leaves in text/plain", () => {
    const html = `<p>正文第一段</p><img src="${YUQUE_IMAGE}" alt="" /><p>正文第二段</p>`;
    const text = `正文第一段\n1623318234328-058ed9d8-161e-4bf5-bdc5-a973cce6ec5d.png\n正文第二段`;
    expect(stripImageAltLines(text, html)).toBe("正文第一段\n正文第二段");
  });

  it("still drops the alt line of a local image card", () => {
    const html = `<img alt="image-5.png" src="https://example.com/a.png" />`;
    expect(stripImageAltLines("看图\nimage-5.png", html)).toBe("看图");
  });

  it("keeps lines that merely mention the image", () => {
    const html = `<img src="${YUQUE_IMAGE}" alt="" />`;
    const text = "这张图叫 1623318234328-058ed9d8-161e-4bf5-bdc5-a973cce6ec5d.png 吗";
    expect(stripImageAltLines(text, html)).toBe(text);
  });
});

describe("imageFileNamesFromHtml", () => {
  it("collects alt names and the decoded last segment of remote urls", () => {
    const html = `<img src="https://example.com/a/foo%20bar.png?x=1" alt="shot.png" />`;
    const names = imageFileNamesFromHtml(html);
    expect(names.has("shot.png")).toBe(true);
    expect(names.has("foo bar.png")).toBe(true);
  });

  it("ignores data: urls", () => {
    const html = `<img src="data:image/png;base64,AAAA" alt="" />`;
    expect(imageFileNamesFromHtml(html).size).toBe(0);
  });
});

describe("copying prompt attachments", () => {
  const workspace = "D:/Projects/Source";
  const doc = ".laji/paste/CPQ 功能设计.docx";

  it("keeps a DOCX and an image as separate references from the prompt text", () => {
    const image = ".laji/paste/screenshot.png";
    const clipboard = buildAttachmentClipboard("帮我看这个需求", [doc, image], ["data:image/png;base64,AAAA"], workspace);

    expect(clipboard.text).toBe(`帮我看这个需求\n\n${doc}`);
    expect(readAttachmentClipboard(clipboard.html)).toEqual({
      scope: "workspace:d:/Projects/Source",
      body: "帮我看这个需求",
      paths: [doc, image],
    });
  });

  it("recognizes a bare pasted attachment path and an absolute path from the same workspace", () => {
    expect(pastedWorkspaceAttachmentPaths(doc, workspace)).toEqual([doc]);
    expect(pastedWorkspaceAttachmentPaths("d:\\projects\\source\\docs\\plan.md", workspace)).toEqual(["docs/plan.md"]);
    expect(pastedWorkspaceAttachmentPaths(`see this file\n${doc}`, workspace)).toEqual([]);
    expect(pastedWorkspaceAttachmentPaths("D:/Projects/Other/docs/plan.md", workspace)).toEqual([]);
    expect(workspaceAttachmentPath(".laji/paste/../../outside.docx", workspace)).toBeNull();
  });
});
