// Guard: 推送对话框要有 IDEA 的中间「完整提交信息」栏。
//
// 症状：Laji 推送对话框只有「提交列表 | 变更文件」两栏，选中提交看不到多行
// 提交信息正文（IDEA 是 提交列表 | message | 文件树 三栏）。
//
// 覆盖两层：
//   1. parsePushLog 单测 —— `git log --pretty=format:<SEP>%h<FS>%s<FS>%b
//      --name-status` 的 body 解析（body 首行混在 line 0、多行正文、空 body、
//      body 行与 name-status 的边界）。
//   2. source-level 断言 —— BranchSwitcher 渲染 .nd-push-msg 中间栏、CSS 有
//      对应规则（vitest 无 jsdom，约定同 test/workspace-add-popover-parity.test.ts）。

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parsePushLog } from "../src/main/git-diff";

const read = (rel: string) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const compact = (s: string) => s.replace(/\s+/g, " ");

const COMMIT_SEP = "\u0001";
const FS = "\u0002";

const chunk = (hash: string, subject: string, body: string, files: string[]) =>
  [`${hash}${FS}${subject}${FS}${body}`, ...files].join("\n");

describe("parsePushLog extracts the full message body", () => {
  it("multi-line body: first line rides in line 0, rest until the name-status block", () => {
    const stdout = [
      chunk("a1b2c3", "fix: 标题", "fix: 标题\n\n正文第一段。\n正文第二行。", [
        "M\tsrc/a.java",
        "A\tsrc/b.java",
      ]),
    ].join(COMMIT_SEP);
    expect(parsePushLog(stdout)).toEqual([
      {
        hash: "a1b2c3",
        subject: "fix: 标题",
        body: "fix: 标题\n\n正文第一段。\n正文第二行。",
        files: [
          { status: "M", path: "src/a.java" },
          { status: "A", path: "src/b.java" },
        ],
      },
    ]);
  });

  it("empty body (%b yields nothing) stays empty and files still parse", () => {
    const stdout = [chunk("d4e5f6", "chore: release", "", ["M\tpom.xml"])].join(COMMIT_SEP);
    const commits = parsePushLog(stdout);
    expect(commits[0]?.body).toBe("");
    expect(commits[0]?.files).toEqual([{ status: "M", path: "pom.xml" }]);
  });

  it("merge commit without file records: everything after line 0 is body", () => {
    const stdout = [chunk("a1b2c3", "Merge branch 'release/6.0'", "Merge branch 'release/6.0'\n\n冲突已解决。", [])].join(
      COMMIT_SEP,
    );
    expect(parsePushLog(stdout)[0]?.body).toBe("Merge branch 'release/6.0'\n\n冲突已解决。");
  });

  it("body line that merely mentions a path is not mistaken for a name-status record", () => {
    const stdout = [chunk("b7c8d9", "fix: x", "fix: x\n\nMELT\tpath with tab-like text", ["M\tsrc/a.java"])].join(
      COMMIT_SEP,
    );
    const c = parsePushLog(stdout)[0];
    expect(c?.body).toBe("fix: x\n\nMELT\tpath with tab-like text");
    expect(c?.files).toEqual([{ status: "M", path: "src/a.java" }]);
  });

  it("REGRESSION: git's trailing newline must not swallow the name-status block into the body", () => {
    // Real `git log … --name-status` output ends with "\n" → the last chunk
    // carries an empty line AFTER the file records. Before the fix the tail
    // scan hit that blank first, so files=[] and the raw "A\t…" lines became
    // the dialog's message pane (the "flat file list" the user saw).
    const stdout =
      [
        chunk("2384db5", "test1", "", [
          "A\t.laji/scratch/20261011-doubao-yearly-restart.xml",
          "D\tsrc/server/recloud-one-meta/src/main/java/recloud/one/meta/converter/MetaAttributeConverter.java",
          "M\tsrc/server/recloud-one-meta/src/main/java/recloud/one/meta/model/MetaAttribute.java",
        ]),
      ].join(COMMIT_SEP) + "\n";
    const c = parsePushLog(stdout)[0];
    expect(c?.body).toBe("");
    expect(c?.files).toEqual([
      { status: "A", path: ".laji/scratch/20261011-doubao-yearly-restart.xml" },
      {
        status: "D",
        path: "src/server/recloud-one-meta/src/main/java/recloud/one/meta/converter/MetaAttributeConverter.java",
      },
      { status: "M", path: "src/server/recloud-one-meta/src/main/java/recloud/one/meta/model/MetaAttribute.java" },
    ]);
  });

  it("REGRESSION: multi-commit output with trailing newline on every chunk", () => {
    const stdout =
      [
        chunk("aaaa111", "first", "first body", ["M\ta.txt"]),
        chunk("bbbb222", "second", "", ["D\tb.txt"]),
      ].join(COMMIT_SEP) + "\n";
    expect(parsePushLog(stdout)).toEqual([
      { hash: "aaaa111", subject: "first", body: "first body", files: [{ status: "M", path: "a.txt" }] },
      { hash: "bbbb222", subject: "second", body: "", files: [{ status: "D", path: "b.txt" }] },
    ]);
  });
});

describe("push dialog renders the IDEA-style message pane", () => {
  const TSX = compact(read("../src/renderer/components/BranchSwitcher.tsx"));
  const CSS = read("../src/renderer/app.css");

  it("BranchSwitcher renders .nd-push-msg between the commits and the file tree", () => {
    const split = TSX.indexOf('<div className="nd-push-split">');
    expect(split, "push split is missing").toBeGreaterThan(-1);
    const msg = TSX.indexOf('nd-push-msg', split);
    expect(msg, ".nd-push-msg pane is missing").toBeGreaterThan(-1);
    const files = TSX.indexOf('<div className="nd-push-files">', split);
    expect(msg, "message pane must sit before the files pane").toBeLessThan(files);
  });

  it("the wire type carries body and the pane wraps pre-formatted text", () => {
    expect(TSX).toContain("body: string");
    expect(compact(read("../src/shared/desktop-messages.ts"))).toContain('"git:pushPreview"');
    const rule = CSS.indexOf(".nd-push-msg {");
    expect(rule, "missing CSS rule: .nd-push-msg").toBeGreaterThan(-1);
    const block = CSS.slice(rule, CSS.indexOf("}", rule));
    expect(block).toContain("white-space: pre-wrap");
  });
});
