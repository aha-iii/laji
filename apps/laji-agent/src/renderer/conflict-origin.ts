// Naming the two sides of a conflict — pure, no React/Monaco, so the rules are
// unit-testable (test/conflict-origin.test.ts).
//
// Why this exists: the merge view used to label the right pane with a bare "对方",
// which reads as "the other branch". For a stash pop conflict — what Laji's Smart
// Checkout (stash → checkout → pop) produces — the right side is YOUR OWN
// uncommitted edits from the branch you just left. Same file, two unrelated
// revisions, so the panes legitimately look nothing alike; without naming both
// origins the user cannot tell why. IDEA names the revisions its merge tool works
// on; this is the same information.

import type { I18n } from "./i18n";

/** Which operation left the index unmerged — mirrors the main process's
 *  `gitConflictSource`. */
export interface ConflictSourceInfo {
  kind: "merge" | "cherry-pick" | "revert" | "rebase" | "stash" | "unknown";
  /** Ours: current branch (the branch being rebased while a rebase runs). */
  branch: string | null;
  /** Incoming side: merged branch name, or the applied commit's short hash. */
  other: string | null;
  /** Subject line of the incoming commit (single-commit operations only). */
  subject: string | null;
  /** stash only: the branch the stashed local changes were made on. */
  stashOn: string | null;
}

/** Commit subjects are unbounded — keep the banner to one line. */
export function cutSubject(subject: string | null): string | null {
  if (subject === null || subject === "") return null;
  return subject.length > 46 ? `${subject.slice(0, 46)}…` : subject;
}

export interface ConflictPaneLabels {
  /** Left pane / "Yours" column header. */
  yours: string;
  /** Right pane / "Theirs" column header — carries the real origin. */
  theirs: string;
  /** One-line operation banner, or null when nothing can be said about the origin. */
  note: string | null;
}

export function conflictPaneLabels(
  t: I18n["t"],
  branch: string | null,
  src: ConflictSourceInfo | null,
): ConflictPaneLabels {
  const yours = branch !== null && branch !== "" ? t("git.conflictYoursBranch", { branch }) : t("git.conflictYours");

  const theirs = ((): string => {
    if (src === null) return t("git.conflictTheirs");
    switch (src.kind) {
      case "merge":
        return src.other !== null ? t("git.conflictTheirsRef", { ref: src.other }) : t("git.conflictTheirs");
      case "cherry-pick":
      case "revert":
      case "rebase":
        return src.other !== null ? t("git.conflictTheirsCommit", { hash: src.other }) : t("git.conflictTheirs");
      case "stash":
        return src.stashOn !== null
          ? t("git.conflictTheirsStash", { branch: src.stashOn })
          : t("git.conflictTheirsStashPlain");
      default:
        return t("git.conflictTheirs");
    }
  })();

  const subject = cutSubject(src?.subject ?? null);
  const note = ((): string | null => {
    if (src === null) return null;
    switch (src.kind) {
      case "merge":
        return src.other !== null && branch !== null ? t("git.conflictOpMerge", { other: src.other, branch }) : null;
      case "cherry-pick":
        return src.other !== null && subject !== null
          ? t("git.conflictOpCherryPick", { hash: src.other, subject })
          : null;
      case "revert":
        return src.other !== null && subject !== null
          ? t("git.conflictOpRevert", { hash: src.other, subject })
          : null;
      case "rebase":
        return src.other !== null && subject !== null
          ? t("git.conflictOpRebase", { hash: src.other, subject })
          : null;
      case "stash":
        return src.stashOn !== null ? t("git.conflictOpStash", { branch: src.stashOn }) : t("git.conflictOpStashPlain");
      default:
        return null;
    }
  })();

  return { yours, theirs, note };
}
