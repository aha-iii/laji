// `gitRewordCommit` runs real git in a throwaway repo: the interesting part is
// not the API shape but that an interactive rebase's `reword` + message editor
// actually fire from the spawn env (`GIT_SEQUENCE_EDITOR` / `GIT_EDITOR`), and
// that the HEAD fast path leaves a staged index alone.
import { execFile } from "node:child_process";import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { gitRewordCommit } from "../src/main/git-diff";

const exec = promisify(execFile);
const dirs: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "reword-"));
  dirs.push(dir);
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "T");
  await git(dir, "config", "commit.gpgsign", "false");
  for (const [n, text] of [
    ["a.txt", "one"],
    ["b.txt", "two"],
    ["c.txt", "three"],
  ] as const) {
    await writeFile(join(dir, n), text);
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", `feat: ${n}`);
  }
  return dir;
}

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("gitRewordCommit", () => {
  it("rewrites the HEAD message, keeps the tree", async () => {
    const dir = await repo();
    const before = await git(dir, "rev-parse", "HEAD^{tree}");
    const res = await gitRewordCommit(dir, await git(dir, "rev-parse", "HEAD"), "fix: reworded head\n\nbody line\n");
    expect(res.ok).toBe(true);
    expect(await git(dir, "log", "-1", "--format=%B")).toBe("fix: reworded head\n\nbody line");
    expect(await git(dir, "rev-parse", "HEAD^{tree}")).toBe(before);
    expect(await git(dir, "log", "-1", "--format=%s", "HEAD~1")).toBe("feat: b.txt");
  });

  it("does not fold a staged-but-uncommitted change into the amend", async () => {
    const dir = await repo();
    await writeFile(join(dir, "staged.txt"), "pending");
    await git(dir, "add", "staged.txt");
    const res = await gitRewordCommit(dir, await git(dir, "rev-parse", "HEAD"), "chore: only the message");
    expect(res.ok).toBe(true);
    expect(await git(dir, "show", "--name-only", "--format=", "HEAD")).toBe("c.txt");
    expect(await git(dir, "diff", "--cached", "--name-only")).toBe("staged.txt");
  });

  it("rewrites an older commit and replays everything above it", async () => {
    const dir = await repo();
    const older = await git(dir, "rev-parse", "HEAD~1");
    const res = await gitRewordCommit(dir, older, "feat: b.txt rewritten");
    expect(res.ok).toBe(true);
    expect(await git(dir, "log", "-1", "--format=%s", "HEAD~1")).toBe("feat: b.txt rewritten");
    expect(await git(dir, "log", "-1", "--format=%s")).toBe("feat: c.txt");
    const names = (await git(dir, "show", "--name-only", "--format=", "HEAD")).split("\n").filter(Boolean);
    expect(names).toEqual(["c.txt"]);
  });

  it("accepts the abbreviated hash the push dialog passes", async () => {
    const dir = await repo();
    const short = await git(dir, "rev-parse", "--short", "HEAD~1");
    const res = await gitRewordCommit(dir, short, "feat: short hash");
    expect(res.ok).toBe(true);
    expect(await git(dir, "log", "-1", "--format=%s", "HEAD~1")).toBe("feat: short hash");
    expect(await git(dir, "log", "-1", "--format=%s")).toBe("feat: c.txt");
  });

  it("refuses a commit that a remote-tracking ref already contains", async () => {
    const dir = await repo();
    const remote = await mkdtemp(join(tmpdir(), "reword-remote-"));
    dirs.push(remote);
    await git(remote, "init", "-q", "--bare");
    await git(dir, "remote", "add", "origin", remote);
    await git(dir, "push", "-q", "-u", "origin", "main");
    const res = await gitRewordCommit(dir, await git(dir, "rev-parse", "HEAD"), "nope");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already pushed");
    expect(await git(dir, "log", "-1", "--format=%s")).toBe("feat: c.txt");
  });

  it("rejects an empty message and a commit outside the branch", async () => {
    const dir = await repo();
    expect((await gitRewordCommit(dir, await git(dir, "rev-parse", "HEAD"), "   ")).ok).toBe(false);
    await git(dir, "checkout", "-q", "-b", "side");
    await git(dir, "commit", "-q", "--allow-empty", "-m", "side only");
    const sideHash = await git(dir, "rev-parse", "HEAD");
    await git(dir, "checkout", "-q", "main");
    const res = await gitRewordCommit(dir, sideHash, "nope");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not on the current branch");
  });
});
