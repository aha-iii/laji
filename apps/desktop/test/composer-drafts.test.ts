// 草稿与工作区的绑定：空草稿没有 session，只能按工作区给暂存桶，否则在 B 工作区写下的
// 文本 / 贴进去的图片（工作区相对路径）会出现在 A 工作区的空草稿里。
import { describe, expect, it } from "vitest";

import {
  readComposerAttachments,
  readComposerDraft,
  workspaceDraftScope,
  writeComposerAttachments,
  writeComposerDraft,
} from "@nerve-ext/webview/composer-drafts";

describe("workspaceDraftScope", () => {
  it("同一工作区的不同写法得到同一个作用域", () => {
    expect(workspaceDraftScope("D:\\ws\\b\\")).toBe(workspaceDraftScope("d:/ws/b"));
  });

  it("不同工作区的作用域不同，无工作区回退到全局空草稿桶", () => {
    expect(workspaceDraftScope("D:/ws/a")).not.toBe(workspaceDraftScope("D:/ws/b"));
    expect(workspaceDraftScope("   ")).toBe("__new-session__");
  });
});

describe("per-workspace draft buckets", () => {
  it("文本与附件按工作区隔离：贴在图 B 的图片不会出现在 A 的空草稿里", () => {
    const a = workspaceDraftScope("D:/ws/a");
    const b = workspaceDraftScope("D:/ws/b");
    const pastedInB = ".laji/paste/paste-shot.png";

    writeComposerDraft(b, "在 B 工作区写的内容");
    writeComposerAttachments(b, [pastedInB]);

    expect(readComposerDraft(b)).toBe("在 B 工作区写的内容");
    expect(readComposerAttachments(b)).toEqual([pastedInB]);

    // A 工作区的空草稿仍是空的：切过去看不到 B 的文本，也看不到 B 的附件 chip。
    expect(readComposerDraft(a)).toBe("");
    expect(readComposerAttachments(a)).toEqual([]);
  });
});
