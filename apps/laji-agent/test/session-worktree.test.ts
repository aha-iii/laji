import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  bindSessionWorktree,
  canCreateSessionWorktree,
  createSessionWorktree,
  listSessionWorktrees,
  removeSessionWorktree,
  resolveSessionWorktree,
} from "../src/main/session-worktree";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=test", ...args], {
    cwd,
    encoding: "utf8",
  });
}

async function initRepo(): Promise<{ repo: string; userData: string }> {
  const root = await mkdtemp(join(tmpdir(), "laji-worktree-"));
  const repo = join(root, "repo");
  const userData = join(root, "user-data");
  await mkdir(repo, { recursive: true });
  await mkdir(userData, { recursive: true });
  git(repo, "init");
  await writeFile(join(repo, "README.md"), "x\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  return { repo, userData };
}

describe("session worktrees", () => {
  it("refuses a directory that is not a git repository", async () => {
    const plain = await mkdtemp(join(tmpdir(), "laji-plain-"));
    const userData = await mkdtemp(join(tmpdir(), "laji-ud-"));
    expect(await canCreateSessionWorktree(plain)).toBe(false);
    const created = await createSessionWorktree({ repoRoot: plain, userDataDir: userData });
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.reason).toBe("not_a_git_repo");
  });

  it("checks out the same commit in a separate directory", async () => {
    const { repo, userData } = await initRepo();
    expect(await canCreateSessionWorktree(repo)).toBe(true);

    const created = await createSessionWorktree({ repoRoot: repo, userDataDir: userData });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // 与原仓库同源：同一份提交、同一个 git common dir。
    expect(existsSync(join(created.record.path, "README.md"))).toBe(true);
    const common = (dir: string) => {
      const raw = git(dir, "rev-parse", "--git-common-dir").trim();
      return realpathSync(raw.startsWith("/") ? raw : join(dir, raw));
    };
    expect(common(created.record.path)).toBe(common(repo));
    expect(created.record.repoRoot).toBe(realpathSync(repo));
  });

  it("resolves a worktree only after the session root run is bound", async () => {
    const { repo, userData } = await initRepo();
    const created = await createSessionWorktree({ repoRoot: repo, userDataDir: userData });
    if (!created.ok) throw new Error(created.reason);

    expect(await resolveSessionWorktree(userData, "run-1")).toBeNull();
    await bindSessionWorktree(userData, created.record.path, "run-1");
    expect(await resolveSessionWorktree(userData, "run-1")).toBe(created.record.path);
  });

  it("removes the checkout and forgets the record", async () => {
    const { repo, userData } = await initRepo();
    const created = await createSessionWorktree({ repoRoot: repo, userDataDir: userData });
    if (!created.ok) throw new Error(created.reason);

    await removeSessionWorktree(userData, created.record.path);
    expect(existsSync(created.record.path)).toBe(false);
    expect(await listSessionWorktrees(userData)).toEqual([]);
  });
});
