// The git read cache is the piece that makes a panel open a memory read instead of
// one or more ~1 s Windows process spawns, so its two failure modes are the ones
// worth pinning down: a stale answer served after a write, and two viewers each
// paying for the same read.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GIT_READ_TTL,
  cachedGitRead,
  gitCacheSize,
  gitReadKey,
  invalidateGitCache,
} from "../src/main/git-cache";

afterEach(() => {
  invalidateGitCache();
  vi.useRealTimers();
});

describe("cachedGitRead", () => {
  it("serves a fresh snapshot from memory and re-reads once the TTL lapses", async () => {
    vi.useFakeTimers();
    invalidateGitCache();
    const load = vi.fn(async () => "v1");

    expect(await cachedGitRead("k", 1_000, load)).toBe("v1");
    expect(await cachedGitRead("k", 1_000, load)).toBe("v1");
    expect(load).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1_500);
    expect(await cachedGitRead("k", 1_000, load)).toBe("v1");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares one load between callers that arrive while it is running", async () => {
    invalidateGitCache();
    let calls = 0;
    let release: (value: string) => void = () => {};
    const load = (): Promise<string> => {
      calls += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };

    // The log tab, the branch chip and the commit tab all ask the moment a
    // workspace opens — one spawn must answer all three.
    const first = cachedGitRead("k", 1_000, load);
    const second = cachedGitRead("k", 1_000, load);
    release("v");

    expect(await first).toBe("v");
    expect(await second).toBe("v");
    expect(calls).toBe(1);
  });

  it("drops every snapshot on invalidate", async () => {
    invalidateGitCache();
    const load = vi.fn(async () => "v");
    await cachedGitRead("a", 60_000, load);
    await cachedGitRead("b", 60_000, load);
    expect(gitCacheSize()).toBe(2);
    expect(await cachedGitRead("a", 60_000, load)).toBe("v");
    expect(load).toHaveBeenCalledTimes(2);

    invalidateGitCache();
    expect(gitCacheSize()).toBe(0);
    await cachedGitRead("a", 60_000, load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("never hands a pre-write answer to a caller that arrives after the write", async () => {
    invalidateGitCache();
    let release: (value: string) => void = () => {};
    const stale = cachedGitRead(
      "k",
      60_000,
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );

    // A commit lands while the status read is still in flight.
    invalidateGitCache();
    expect(await cachedGitRead("k", 60_000, async () => "after-write")).toBe("after-write");

    release("before-write");
    expect(await stale).toBe("before-write");
    // The orphaned answer is discarded, so the next read still sees post-write data.
    expect(await cachedGitRead("k", 60_000, async () => "later")).toBe("after-write");
    expect(gitCacheSize()).toBe(1);
  });

  it("does not cache a failed load", async () => {
    invalidateGitCache();
    await expect(
      cachedGitRead("k", 60_000, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(gitCacheSize()).toBe(0);
    expect(await cachedGitRead("k", 60_000, async () => "v")).toBe("v");
  });
});

describe("gitReadKey", () => {
  it("keys by workspace and by params, ignoring property order", () => {
    expect(gitReadKey("git:log", "C:/w", { limit: 200, skip: 0 })).toBe(
      gitReadKey("git:log", "C:/w", { skip: 0, limit: 200 }),
    );
    // The branch chip reads limit=1 while the log tab reads the full page: never
    // let one answer for the other.
    expect(gitReadKey("git:log", "C:/w", { limit: 200 })).not.toBe(gitReadKey("git:log", "C:/w", { limit: 1 }));
    expect(gitReadKey("git:status", "C:/a", {})).not.toBe(gitReadKey("git:status", "C:/b", {}));
  });

  it("only caches the channels listed in GIT_READ_TTL", () => {
    expect(gitReadKey("git:status", "C:/w", {})).not.toBeNull();
    expect(gitReadKey("git:log", "C:/w", { limit: 1 })).not.toBeNull();
    // Diffs and per-file reads are ref/file specific — cached answers would be
    // wrong far more often than they would be useful.
    expect(gitReadKey("git:diff", "C:/w", {})).toBeNull();
    expect(gitReadKey("files:read", "C:/w", {})).toBeNull();
    expect(Object.keys(GIT_READ_TTL)).toEqual(
      expect.arrayContaining(["git:status", "git:log", "git:unmergedFiles", "git:conflictSource", "git:squashUndoInfo"]),
    );
  });
});
