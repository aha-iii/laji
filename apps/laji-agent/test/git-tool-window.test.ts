// Commit / Git tool windows: the main-process git helpers, exercised against a real
// repository in a temp directory (no mocks — the parsing bugs live in the porcelain
// output format, so faking it would test nothing).

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  gitAddFiles,
  gitBranchCreate,
  gitBranchDelete,
  gitCherryPick,
  gitCheckoutBranch,
  gitCheckoutForce,
  gitCheckoutSmart,
  gitCommit,
  gitCommitFileDiff,
  gitCreatePatch,
  gitDeleteFiles,
  gitDropCommit,
  gitLogSummary,
  gitPush,
  gitResetMixed,
  gitRevert,
  gitSquashCommit,
  gitSquashUndoInfo,
  gitStatusSummary,
  gitTagCreate,
  gitUndoSquash,
  gitWorktreeDiff,
} from "../src/main/git-diff";

const execFileAsync = promisify(execFile);

/** Work-tree content of a workspace-relative file (mixed-reset assertions). */
async function readFileForTest(relPath: string): Promise<string> {
  return readFile(join(repo, relPath), "utf8");
}

let repo = "";

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return stdout;
}

async function write(relPath: string, content: string): Promise<void> {
  const abs = join(repo, relPath);
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, content, "utf8");
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "laji-git-"));
  await git("init", "-b", "main");
  // Identity + no signing/CRLF noise: the assertions compare file text verbatim.
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test User");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.autocrlf", "false");
});

afterEach(async () => {
  if (repo === "") return;
  // Windows keeps file handles alive briefly after git exits; retry the cleanup.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rm(repo, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
});

describe("gitLogSummary", () => {
  it("reports a non-repo directory as isRepo:false", async () => {
    const plain = await mkdtemp(join(tmpdir(), "laji-plain-"));
    try {
      const view = await gitLogSummary(plain);
      expect(view.isRepo).toBe(false);
      expect(view.commits).toEqual([]);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("walks the ref it is given: a remote-only branch is invisible from HEAD", async () => {
    await write("f.txt", "base\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    const base = (await git("rev-parse", "HEAD")).trim();
    await write("f.txt", "base\nmain\n");
    await git("add", "-A");
    await git("commit", "-m", "main only");

    // A remote-tracking branch whose tip is not reachable from HEAD — the case the
    // log tab's branch filter used to turn into an empty list.
    await git("checkout", "-b", "bug/x", base);
    await write("g.txt", "fix\n");
    await git("add", "-A");
    await git("commit", "-m", "fix on branch");
    const tip = (await git("rev-parse", "HEAD")).trim();
    await git("update-ref", "refs/remotes/origin/bug/x", tip);
    await git("checkout", "main");

    const head = await gitLogSummary(repo);
    expect(head.commits.map((c) => c.subject)).toEqual(["main only", "base"]);

    const branch = await gitLogSummary(repo, 200, 0, "origin/bug/x");
    expect(branch.commits.map((c) => c.subject)).toEqual(["fix on branch", "base"]);
  });

  it("returns no commits for an empty repository but still reports the branch", async () => {
    const view = await gitLogSummary(repo);
    expect(view.isRepo).toBe(true);
    expect(view.branch).toBe("main");
    expect(view.localBranches).toContain("main");
    expect(view.commits).toEqual([]);
  });

  it("parses subject, author, refs and the changed files of each commit", async () => {
    await write("a.txt", "one\n");
    await git("add", "a.txt");
    await git("commit", "-m", "feat: add a");
    await write("b.txt", "two\n");
    await write("a.txt", "one changed\n");
    await git("add", "-A");
    await git("commit", "-m", "fix: touch both");

    const view = await gitLogSummary(repo);
    expect(view.commits).toHaveLength(2);
    const [head, previous] = view.commits;
    expect(head?.subject).toBe("fix: touch both");
    expect(head?.author).toBe("Test User");
    expect(head?.hash).toHaveLength(40);
    expect(head?.short).toBe(head?.hash.slice(0, 7));
    // HEAD decoration rides along so the log can label the current branch.
    expect(head?.refs.some((r) => r.includes("main"))).toBe(true);
    expect(head?.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual(["A:b.txt", "M:a.txt"]);
    expect(previous?.subject).toBe("feat: add a");
    expect(previous?.files).toEqual([{ status: "A", path: "a.txt" }]);
  });

  it("pages history with skip so the log can load more on scroll", async () => {
    for (const n of ["1", "2", "3", "4", "5"]) {
      await write(`f${n}.txt`, `${n}\n`);
      await git("add", "-A");
      await git("commit", "-m", `commit ${n}`);
    }
    const all = await gitLogSummary(repo);
    expect(all.commits.map((c) => c.subject)).toEqual([
      "commit 5",
      "commit 4",
      "commit 3",
      "commit 2",
      "commit 1",
    ]);

    const page1 = await gitLogSummary(repo, 2);
    expect(page1.commits.map((c) => c.subject)).toEqual(["commit 5", "commit 4"]);

    const page2 = await gitLogSummary(repo, 2, 2);
    expect(page2.commits.map((c) => c.subject)).toEqual(["commit 3", "commit 2"]);

    // Last page is short — that's the frontend's hasMore:false signal.
    const page3 = await gitLogSummary(repo, 2, 4);
    expect(page3.commits.map((c) => c.subject)).toEqual(["commit 1"]);

    // Pages interleave cleanly: page1 + page2 covers everything except the tail.
    expect([...page1.commits, ...page2.commits].slice(0, 4).map((c) => c.subject)).toEqual(
      all.commits.slice(0, 4).map((c) => c.subject),
    );
  });

  it("keeps a merge commit and a rename's destination path", async () => {
    await write("keep.txt", "keep\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    await git("checkout", "-b", "side");
    await write("side.txt", "side\n");
    await git("add", "-A");
    await git("commit", "-m", "side change");
    await git("checkout", "main");
    await write("main.txt", "main\n");
    await git("add", "-A");
    await git("commit", "-m", "main change");
    await git("merge", "--no-ff", "-m", "merge side", "side");

    const merged = await gitLogSummary(repo);
    expect(merged.commits[0]?.subject).toBe("merge side");
    expect(merged.localBranches.sort()).toEqual(["main", "side"]);

    await git("mv", "keep.txt", "renamed.txt");
    await git("commit", "-m", "rename keep");
    const renamed = await gitLogSummary(repo);
    expect(renamed.commits[0]?.files).toEqual([{ status: "R", path: "renamed.txt" }]);
  }, 30_000);
});

describe("gitCommit", () => {
  it("commits only the ticked paths and leaves the others modified", async () => {
    await write("a.txt", "a\n");
    await write("b.txt", "b\n");
    await git("add", "-A");
    await git("commit", "-m", "base");

    await write("a.txt", "a v2\n");
    await write("b.txt", "b v2\n");
    await write("new.txt", "new\n");

    const result = await gitCommit(repo, { message: "chore: only a", paths: ["a.txt", "new.txt"] });
    expect(result.ok).toBe(true);
    expect(result.hash).toHaveLength(40);

    const view = await gitLogSummary(repo);
    expect(view.commits[0]?.subject).toBe("chore: only a");
    expect(view.commits[0]?.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual(["A:new.txt", "M:a.txt"]);
    // b.txt was not ticked: it must still be an uncommitted modification.
    const status = await git("status", "--porcelain");
    expect(status).toContain("M b.txt");
  });

  it("handles a deletion and a file whose name has spaces", async () => {
    await write("gone.txt", "bye\n");
    await write("with space.txt", "space\n");
    await git("add", "-A");
    await git("commit", "-m", "base");

    await rm(join(repo, "gone.txt"));
    await write("with space.txt", "space v2\n");

    const result = await gitCommit(repo, { message: "chore: delete and edit", paths: ["gone.txt", "with space.txt"] });
    expect(result.ok).toBe(true);
    const view = await gitLogSummary(repo);
    expect(view.commits[0]?.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
      "D:gone.txt",
      "M:with space.txt",
    ]);
  });

  it("amends the previous commit and replaces its message", async () => {
    await write("a.txt", "a\n");
    await git("add", "-A");
    await git("commit", "-m", "first message");

    await write("a.txt", "a amended\n");
    const result = await gitCommit(repo, { message: "first message (amended)", paths: ["a.txt"], amend: true });
    expect(result.ok).toBe(true);

    const view = await gitLogSummary(repo);
    expect(view.commits).toHaveLength(1);
    expect(view.commits[0]?.subject).toBe("first message (amended)");
  });

  it("skips ticked files that vanished before the commit instead of failing", async () => {
    await write("a.txt", "a\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    await write("keep.txt", "keep\n");
    await write("gone.txt", "gone\n");

    // The paste image got cleaned up between rendering the list and committing.
    await rm(join(repo, "gone.txt"));

    const result = await gitCommit(repo, { message: "chore: partial", paths: ["keep.txt", "gone.txt"] });
    expect(result.ok, result.error ?? "commit failed").toBe(true);
    expect(result.skipped).toEqual(["gone.txt"]);

    const view = await gitLogSummary(repo);
    expect(view.commits[0]?.files.map((f) => `${f.status}:${f.path}`)).toEqual(["A:keep.txt"]);

    // Everything phantom: a clean refusal, not a raw git pathspec error.
    const allGone = await gitCommit(repo, { message: "chore: nothing left", paths: ["gone.txt", "also-gone.txt"] });
    expect(allGone.ok).toBe(false);
    expect(allGone.error).toContain("no longer exist");
  });

  it("refuses an empty message and reports git's refusal for an empty commit", async () => {
    const empty = await gitCommit(repo, { message: "   ", paths: [] });
    expect(empty.ok).toBe(false);

    await write("a.txt", "a\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    const nothing = await gitCommit(repo, { message: "nothing to do", paths: [] });
    expect(nothing.ok).toBe(false);
    expect(nothing.error ?? "").not.toBe("");
  });
});

describe("gitPush", () => {
  it("pushes the current branch to a (local bare) remote", async () => {
    const remoteDir = await mkdtemp(join(tmpdir(), "laji-remote-"));
    try {
      await execFileAsync("git", ["init", "--bare", "-b", "main", remoteDir], { encoding: "utf8" });
      await git("remote", "add", "origin", remoteDir.replace(/\\/g, "/"));
      await write("a.txt", "a\n");
      await git("add", "-A");
      await git("commit", "-m", "base");
      await git("branch", "-M", "main");
      // main has no upstream yet — IDEA's push handles this via `-u`, ours surfaces the error.
      await git("push", "-u", "origin", "main");

      await write("a.txt", "a v2\n");
      const commit = await gitCommit(repo, { message: "chore: next", paths: ["a.txt"] });
      expect(commit.ok).toBe(true);

      const pushed = await gitPush(repo);
      expect(pushed.ok).toBe(true);

      const ls = await execFileAsync("git", ["-C", repo, "ls-remote", "origin", "refs/heads/main"], {
        encoding: "utf8",
      });
      expect(ls.stdout).toContain(commit.hash!);
    } finally {
      await rm(remoteDir, { recursive: true, force: true });
    }
  }, 40_000);

  it("fails with git's own message when there is no upstream", async () => {
    await write("a.txt", "a\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    const pushed = await gitPush(repo);
    expect(pushed.ok).toBe(false);
    expect(pushed.error ?? "").not.toBe("");
  });
});

describe("git diff payloads", () => {
  it("returns HEAD vs working tree for a modified file", async () => {
    await write("a.txt", "before\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    await write("a.txt", "after\n");

    const diff = await gitWorktreeDiff(repo, "a.txt", 1_000_000);
    expect(diff.original).toBe("before\n");
    expect(diff.modified).toBe("after\n");
    expect(diff.missing).toBeFalsy();
  });

  it("treats an untracked file as new (empty base) and flags a deleted one", async () => {
    await write("tracked.txt", "x\n");
    await git("add", "-A");
    await git("commit", "-m", "base");

    await write("untracked.txt", "fresh\n");
    const added = await gitWorktreeDiff(repo, "untracked.txt", 1_000_000);
    expect(added.original).toBe("");
    expect(added.modified).toBe("fresh\n");

    await rm(join(repo, "tracked.txt"));
    const deleted = await gitWorktreeDiff(repo, "tracked.txt", 1_000_000);
    expect(deleted.original).toBe("x\n");
    expect(deleted.missing).toBe(true);
  });

  it("flags a binary file so the editor shows its placeholder", async () => {
    await writeFile(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const diff = await gitWorktreeDiff(repo, "blob.bin", 1_000_000);
    expect(diff.binary).toBe(true);
  });

  it("compares a commit against its first parent", async () => {
    await write("a.txt", "v1\n");
    await git("add", "-A");
    await git("commit", "-m", "v1");
    await write("a.txt", "v2\n");
    await git("commit", "-am", "v2");

    const log = await gitLogSummary(repo);
    const head = log.commits[0];
    expect(head).toBeDefined();
    const diff = await gitCommitFileDiff(repo, head!.hash, "a.txt", 1_000_000);
    expect(diff.original).toBe("v1\n");
    expect(diff.modified).toBe("v2\n");
  });
});

describe("git tool window mutations", () => {
  it("deletes a file that is already gone without a pathspec error", async () => {
    await write("staged.txt", "a\n");
    await git("add", "-A");

    // Row outlives the file: an unversioned file removed outside the panel. Staging
    // that path used to fail with "pathspec did not match any files" even though the
    // delete itself had already succeeded.
    const untracked = await gitDeleteFiles(repo, ["never-tracked.txt"]);
    expect(untracked.ok, untracked.error ?? "delete failed").toBe(true);

    const staged = await gitDeleteFiles(repo, ["staged.txt"]);
    expect(staged.ok, staged.error ?? "delete failed").toBe(true);
    // Staging the removal drops the entry entirely, so the row leaves the list.
    expect((await git("status", "--porcelain")).trim()).toBe("");
  });

  it("stages an added file and skips the ones that vanished", async () => {
    await write("live.txt", "live\n");
    const added = await gitAddFiles(repo, ["live.txt", "gone.txt"]);
    expect(added.ok, added.error ?? "add failed").toBe(true);
    expect((await git("status", "--porcelain")).trim()).toBe("A  live.txt");

    const allGone = await gitAddFiles(repo, ["gone.txt"]);
    expect(allGone.ok, allGone.error ?? "add failed").toBe(true);
  });

  it("creates, checks out and deletes a branch; refuses a bad name", async () => {
    await write("seed.txt", "seed\n");
    await git("add", "-A");
    await git("commit", "-m", "seed");

    const created = await gitBranchCreate(repo, "feature/x1");
    expect(created.ok).toBe(true);

    const checkedOut = await gitCheckoutBranch(repo, "feature/x1");
    expect(checkedOut.ok).toBe(true);
    expect(await git("rev-parse", "--abbrev-ref", "HEAD")).toContain("feature/x1");

    await git("checkout", "main");
    const removed = await gitBranchDelete(repo, "feature/x1");
    expect(removed.ok).toBe(true);

    const bad = await gitCheckoutBranch(repo, "-oProxyCommand=evil");
    expect(bad.ok).toBe(false);
  });

  it("creates a tag and cherry-picks / reverts a commit", async () => {
    await write("cp.txt", "one\n");
    await git("add", "-A");
    await git("commit", "-m", "base");
    await write("cp.txt", "two\n");
    await git("add", "-A");
    await git("commit", "-m", "change to pick");
    const { stdout } = await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" });
    const hash = stdout.trim();

    const tag = await gitTagCreate(repo, "v9-test", hash);
    expect(tag.ok).toBe(true);
    expect(await git("tag", "--list", "v9-test")).toContain("v9-test");

    const picked = await gitCherryPick(repo, hash);
    expect(picked.ok).toBe(false); // same content re-applied → empty commit, git refuses

    const reverted = await gitRevert(repo, hash);
    expect(reverted.ok).toBe(true);
    const log = await gitLogSummary(repo);
    expect(log.commits[0]?.subject).toContain(`Revert "change to pick"`);
  });

  it("resets the current branch keeping the working tree (mixed)", async () => {
    await write("r.txt", "v1\n");
    await git("add", "-A");
    await git("commit", "-m", "r1");
    const { stdout } = await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" });
    const hash = stdout.trim();

    await write("r.txt", "v2\n");
    await git("add", "-A");
    await git("commit", "-m", "r2");

    const reset = await gitResetMixed(repo, hash);
    expect(reset.ok).toBe(true);
    const log = await gitLogSummary(repo);
    expect(log.commits[0]?.subject).toBe("r1");
    // Mixed keeps the work tree content of the dropped commit.
    expect(await readFileForTest("r.txt")).toBe("v2\n");
  });

  it("blocks checkout when local changes collide, then smart/force resolve it", async () => {
    await write("a.txt", "l1\nl2\nl3\n");
    await git("add", "-A");
    await git("commit", "-m", "base");

    await git("checkout", "-b", "b1");
    await write("a.txt", "l1\nl2\nb1-line3\n");
    await git("add", "-A");
    await git("commit", "-m", "b1 change");
    await git("checkout", "main");

    // Uncommitted edit to line 1 — a different line than b1 changed.
    await write("a.txt", "local-l1\nl2\nl3\n");
    const blocked = await gitCheckoutBranch(repo, "b1");
    expect(blocked.ok).toBe(false);
    expect(blocked.error ?? "").toContain("would be overwritten by checkout");

    // Smart: stash → switch → pop; both the b1 change and the local edit survive.
    const smart = await gitCheckoutSmart(repo, "b1");
    expect(smart.ok).toBe(true);
    expect(await git("rev-parse", "--abbrev-ref", "HEAD")).toContain("b1");
    expect(await readFileForTest("a.txt")).toBe("local-l1\nl2\nb1-line3\n");

    // Force: discard whatever is in the way.
    await git("checkout", "--", "a.txt"); // back to b1's committed content so main is reachable
    await git("checkout", "main");
    await write("a.txt", "local-l1\nl2\nl3\n");
    const force = await gitCheckoutForce(repo, "b1");
    expect(force.ok).toBe(true);
    expect(await readFileForTest("a.txt")).toBe("l1\nl2\nb1-line3\n");

    // Smart with a clean tree: no stash entry is created, no phantom pop error.
    await git("checkout", "main");
    const clean = await gitCheckoutSmart(repo, "b1");
    expect(clean.ok).toBe(true);
    expect(clean.error).toBeUndefined();
  });
});

describe("git history rewriting (drop / squash / patch)", () => {
  it("drops a middle commit and replays the rest", async () => {
    await write("d.txt", "v1\n");
    await git("add", "-A");
    await git("commit", "-m", "d1");
    await write("d.txt", "v2\n");
    await git("add", "-A");
    await git("commit", "-m", "d2");
    await write("e.txt", "v3\n");
    await git("add", "-A");
    await git("commit", "-m", "d3");
    const log = await gitLogSummary(repo);
    const d2 = log.commits.find((c) => c.subject === "d2");
    expect(d2).toBeDefined();

    const dropped = await gitDropCommit(repo, d2!.hash);
    expect(dropped.ok, dropped.error ?? "drop failed").toBe(true);
    const after = await gitLogSummary(repo);
    expect(after.commits.map((c) => c.subject)).toEqual(["d3", "d1"]);
    // d2 was dropped, so its v2 change is gone; d3 only touched e.txt.
    expect(await readFileForTest("d.txt")).toBe("v1\n");
  });

  it("squashes a commit into its parent with a provided message", async () => {
    await write("a0.txt", "a0\n");
    await git("add", "-A");
    await git("commit", "-m", "s0");
    await write("a.txt", "a1\n");
    await git("add", "-A");
    await git("commit", "-m", "s1");
    await write("b.txt", "b1\n");
    await git("add", "-A");
    await git("commit", "-m", "s2");
    const log = await gitLogSummary(repo);
    const s2 = log.commits.find((c) => c.subject === "s2");
    expect(s2).toBeDefined();

    const squashed = await gitSquashCommit(repo, [s2!.hash], "combined: s1 + s2");
    expect(squashed.ok, squashed.error ?? "squash failed").toBe(true);
    const after = await gitLogSummary(repo);
    expect(after.commits.map((c) => c.subject)).toEqual(["combined: s1 + s2", "s0"]);
    expect(await readFileForTest("a.txt")).toBe("a1\n");
    expect(await readFileForTest("b.txt")).toBe("b1\n");
  }, 30_000);

  it("squashes a run of adjacent commits into one", async () => {
    await write("m0.txt", "m0\n");
    await git("add", "-A");
    await git("commit", "-m", "q0");
    await write("m1.txt", "m1\n");
    await git("add", "-A");
    await git("commit", "-m", "q1");
    await write("m2.txt", "m2\n");
    await git("add", "-A");
    await git("commit", "-m", "q2");
    await write("m3.txt", "m3\n");
    await git("add", "-A");
    await git("commit", "-m", "q3");
    const log = await gitLogSummary(repo);
    const bySubject = (s: string) => log.commits.find((c) => c.subject === s)!;
    // Newest-first, like the log view: q3, q2, q1 folded into one; q0 untouched.
    const squashed = await gitSquashCommit(
      repo,
      [bySubject("q3").hash, bySubject("q2").hash, bySubject("q1").hash],
      "squashed q1..q3",
    );
    expect(squashed.ok, squashed.error ?? "squash failed").toBe(true);
    const after = await gitLogSummary(repo);
    expect(after.commits.map((c) => c.subject)).toEqual(["squashed q1..q3", "q0"]);
    expect(await readFileForTest("m1.txt")).toBe("m1\n");
    expect(await readFileForTest("m2.txt")).toBe("m2\n");
    expect(await readFileForTest("m3.txt")).toBe("m3\n");
  }, 30_000);

  it("rejects a non-contiguous squash selection", async () => {
    await write("n0.txt", "n0\n");
    await git("add", "-A");
    await git("commit", "-m", "r0");
    await write("n1.txt", "n1\n");
    await git("add", "-A");
    await git("commit", "-m", "r1");
    await write("n2.txt", "n2\n");
    await git("add", "-A");
    await git("commit", "-m", "r2");
    await write("n3.txt", "n3\n");
    await git("add", "-A");
    await git("commit", "-m", "r3");
    const log = await gitLogSummary(repo);
    const bySubject = (s: string) => log.commits.find((c) => c.subject === s)!;
    // r3 and r1 are separated by r2 → not foldable.
    const squashed = await gitSquashCommit(
      repo,
      [bySubject("r3").hash, bySubject("r1").hash],
      "should not happen",
    );
    expect(squashed.ok).toBe(false);
    expect(squashed.error).toContain("contiguous");
    const after = await gitLogSummary(repo);
    expect(after.commits.map((c) => c.subject)).toEqual(["r3", "r2", "r1", "r0"]);
  }, 30_000);

  it("records squash undo info and undoes it even with a dirty tree", async () => {
    await write("u0.txt", "u0\n");
    await git("add", "-A");
    await git("commit", "-m", "u0");
    await write("u1.txt", "u1\n");
    await git("add", "-A");
    await git("commit", "-m", "u1");
    await write("u2.txt", "u2\n");
    await git("add", "-A");
    await git("commit", "-m", "u2");
    const headBefore = (await git("rev-parse", "HEAD")).trim();

    const squashed = await gitSquashCommit(repo, [(await gitLogSummary(repo)).commits[0]!.hash], "combined: u1 + u2");
    expect(squashed.ok, squashed.error ?? "squash failed").toBe(true);
    expect((await gitLogSummary(repo)).commits.map((c) => c.subject)).toEqual(["combined: u1 + u2", "u0"]);

    const info = await gitSquashUndoInfo(repo);
    expect(info.found).toBe(true);
    expect(info.branch).toBe("main");
    expect(info.headBefore).toBe(headBefore);

    // Dirty tree: squash autostashes, so right after one the tree is typically dirty —
    // Undo must autostash the same way instead of refusing (IDEA's flow stays usable).
    await write("u1.txt", "dirty local edit\n");
    const undone = await gitUndoSquash(repo, info.headBefore!);
    expect(undone.ok, undone.error ?? "undo failed").toBe(true);
    expect((await gitLogSummary(repo)).commits.map((c) => c.subject)).toEqual(["u2", "u1", "u0"]);
    // The local edit survives the autostash round-trip.
    expect(await readFileForTest("u1.txt")).toBe("dirty local edit\n");

    // The record is consumed — but the reflog fallback still infers the same point,
    // so a repeat right-click offers an (idempotent) undo to the same commit.
    const again = await gitSquashUndoInfo(repo);
    expect(again.found).toBe(true);
    expect(again.headBefore).toBe(headBefore);
    // ~30 git spawns at ~1 s each on a machine where process creation is hooked by
    // endpoint security (see probeRepo in git-diff.ts) — the 30 s default is a
    // Windows-specific false alarm, not a behaviour change.
  }, 120_000);

  it("infers the undo point from the reflog when the record file is missing", async () => {
    await write("w0.txt", "w0\n");
    await git("add", "-A");
    await git("commit", "-m", "w0");
    await write("w1.txt", "w1\n");
    await git("add", "-A");
    await git("commit", "-m", "w1");
    await write("w2.txt", "w2\n");
    await git("add", "-A");
    await git("commit", "-m", "w2");
    const headBefore = (await git("rev-parse", "HEAD")).trim();
    const squashed = await gitSquashCommit(repo, [(await gitLogSummary(repo)).commits[0]!.hash], "combined: w1 + w2");
    expect(squashed.ok, squashed.error ?? "squash failed").toBe(true);

    // Older builds didn't write the record — simulate that by deleting it.
    await rm(join(repo, ".git", "laji-squash-undo.json"), { force: true });
    const info = await gitSquashUndoInfo(repo);
    expect(info.found).toBe(true);
    expect(info.branch).toBe("main");
    expect(info.headBefore).toBe(headBefore);
    // Reflog inference recovers the result hash; folded subjects are NOT
    // reflog-recoverable (git labels fixup steps with the absorbing commit).
    expect(info.result).toBeDefined();
    expect(info.folded ?? []).toEqual([]);
  }, 30_000);

  it("reports squash undo info from another branch as other-branch", async () => {    await write("v0.txt", "v0\n");
    await git("add", "-A");
    await git("commit", "-m", "v0");
    await write("v1.txt", "v1\n");
    await git("add", "-A");
    await git("commit", "-m", "v1");
    await write("v2.txt", "v2\n");
    await git("add", "-A");
    await git("commit", "-m", "v2");
    const squashed = await gitSquashCommit(repo, [(await gitLogSummary(repo)).commits[0]!.hash], "combined: v1 + v2");
    expect(squashed.ok, squashed.error ?? "squash failed").toBe(true);

    await git("checkout", "-b", "elsewhere");
    const info = await gitSquashUndoInfo(repo);
    expect(info.found).toBe(false);
    expect(info.reason).toBe("other-branch");
    expect(info.branch).toBe("main");
  }, 30_000);

  it("writes a format-patch for one commit", async () => {
    await write("p.txt", "p\n");
    await git("add", "-A");
    await git("commit", "-m", "patched commit");
    const log = await gitLogSummary(repo);
    const head = log.commits[0]!;
    const patch = await gitCreatePatch(repo, head.hash);
    expect(patch.ok, patch.error ?? "patch failed").toBe(true);
    expect(patch.path).toBeDefined();
    const content = await readFile(patch.path!, "utf8");
    expect(content).toContain("From");
    expect(content).toContain("patched commit");
  });
});

describe("gitStatusSummary", () => {
  it("lists every untracked file past the old 512 KB output ceiling", async () => {
    // The Source Control tab used to run this read through `execFile` with a
    // 512 KB maxBuffer. Past that budget Node rejects the call outright and the
    // tab showed "No changes to commit" over a dirty tree — reproduced on a repo
    // whose `status -uall -z` was 542 KB because of ~6.6 k untracked files.
    // Long names keep the file count (and this test) small: ~195 bytes a row.
    const dir = `u${"d".repeat(40)}`;
    const stem = "f".repeat(140);
    const count = 3_100;
    await mkdir(join(repo, dir), { recursive: true });
    for (let i = 0; i < count; i += 200) {
      await Promise.all(
        Array.from({ length: Math.min(200, count - i) }, (_, k) =>
          writeFile(join(repo, dir, `${stem}${i + k}.txt`), "", "utf8"),
        ),
      );
    }
    // The premise has to hold, or this test proves nothing about the ceiling.
    const raw = await execFileAsync(
      "git",
      ["-C", repo, "status", "--porcelain", "--branch", "--untracked-files=all", "-z"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    expect(Buffer.byteLength(raw.stdout, "utf8")).toBeGreaterThan(512 * 1024);

    const view = await gitStatusSummary(repo);
    expect(view.error).toBeUndefined();
    expect(view.isRepo).toBe(true);
    expect(view.changes.length).toBe(count);
  }, 120_000);
});
