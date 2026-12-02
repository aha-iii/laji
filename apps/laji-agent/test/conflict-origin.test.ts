// The conflict dialogs must NAME both sides of a conflict. A stash pop conflict —
// what Smart Checkout (stash → checkout → pop) produces — puts the user's OWN
// uncommitted edits from the branch they left on the right, so a bare "对方" reads
// as "the other branch" and makes the two panes look inexplicably different.
import { describe, expect, it } from "vitest";

import { conflictPaneLabels, cutSubject, type ConflictSourceInfo } from "../src/renderer/conflict-origin";
import { makeI18n } from "../src/renderer/i18n";

const t = makeI18n("zh-CN").t;

/** The real case from D:\workspace\one\sdk\6.0-release-merge\recloud-platform:
 *  pom.xml conflicted by Smart Checkout's stash pop. */
const STASH_POP: ConflictSourceInfo = {
  kind: "stash",
  branch: "bug/5.3.3.8-log4j",
  other: null,
  subject: "laji smart-checkout origin/bug/5.3.3.8-log4j",
  stashOn: "release/6.0-test",
};

describe("conflictPaneLabels", () => {
  it("names the stash source of a Smart Checkout stash pop conflict", () => {
    const { yours, theirs, note } = conflictPaneLabels(t, STASH_POP.branch, STASH_POP);
    expect(yours).toBe("我方（bug/5.3.3.8-log4j）");
    expect(theirs).toBe("暂存的本地改动（来自 release/6.0-test）");
    expect(note).toContain("暂存的本地改动");
    expect(note).toContain("release/6.0-test");
    // The whole point: it must NOT claim the right side is another branch's commits.
    expect(theirs).not.toBe("对方");
  });

  it("names the merged branch of a merge conflict", () => {
    const src: ConflictSourceInfo = {
      kind: "merge",
      branch: "main",
      other: "feat/git",
      subject: "feat change",
      stashOn: null,
    };
    const { yours, theirs, note } = conflictPaneLabels(t, src.branch, src);
    expect(yours).toBe("我方（main）");
    expect(theirs).toBe("对方（feat/git）");
    expect(note).toBe("正在合并 feat/git → main");
  });

  it("names the applied commit of a cherry-pick / revert / rebase conflict", () => {
    for (const kind of ["cherry-pick", "revert", "rebase"] as const) {
      const src: ConflictSourceInfo = { kind, branch: "topic", other: "61c39a4", subject: "side change", stashOn: null };
      const { yours, theirs, note } = conflictPaneLabels(t, src.branch, src);
      expect(yours).toBe("我方（topic）");
      expect(theirs).toBe("对方（61c39a4）");
      expect(note).toContain("61c39a4");
      expect(note).toContain("side change");
    }
  });

  it("falls back to the generic labels when the operation is unknown or fields are missing", () => {
    expect(conflictPaneLabels(t, "main", null)).toEqual({ yours: "我方（main）", theirs: "对方", note: null });
    const bare: ConflictSourceInfo = { kind: "unknown", branch: "main", other: null, subject: null, stashOn: null };
    expect(conflictPaneLabels(t, "main", bare)).toEqual({ yours: "我方（main）", theirs: "对方", note: null });
    // A detached HEAD (rebase in flight, head-name unreadable) still labels ours.
    const detached: ConflictSourceInfo = { kind: "stash", branch: null, other: null, subject: null, stashOn: null };
    expect(conflictPaneLabels(t, null, detached)).toEqual({
      yours: "我方",
      theirs: "暂存的本地改动",
      note: "正在应用暂存的本地改动（不是分支的提交内容）",
    });
  });

  it("keeps the banner to one line and degrades to labels when the subject is unknown", () => {
    expect(cutSubject("short subject")).toBe("short subject");
    expect(cutSubject(null)).toBeNull();
    expect(cutSubject("")).toBeNull();
    expect(cutSubject("x".repeat(60))).toHaveLength(47);
    const noSubject: ConflictSourceInfo = {
      kind: "cherry-pick",
      branch: "main",
      other: "abc1234",
      subject: null,
      stashOn: null,
    };
    expect(conflictPaneLabels(t, "main", noSubject).note).toBeNull();
    expect(conflictPaneLabels(t, "main", noSubject).theirs).toBe("对方（abc1234）");
  });
});
