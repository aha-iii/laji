import { describe, expect, it, vi } from "vitest";
import type { ResolvedMarkdownFileLink } from "@laji/markdown-contract";
import { markdownFileLinkChecks } from "../src/file-links";

const reference = ".laji/scratch/链接 验收.md";
const absolutePath = "D:/laji/.laji/scratch/链接 验收.md";
const file = { reference, absolutePath };

describe("Markdown file link checks", () => {
  it("publishes cold exact matches before a missing path finishes its workspace search", async () => {
    let finishSearch!: (files: ResolvedMarkdownFileLink[]) => void;
    let searchStarted!: () => void;
    const started = new Promise<void>((resolve) => { searchStarted = resolve; });
    const delayed = new Promise<ResolvedMarkdownFileLink[]>((resolve) => { finishSearch = resolve; });
    const resolve = vi.fn((_paths: string[], options?: { exact?: boolean }) => {
      if (options?.exact) return Promise.resolve([file]);
      searchStarted();
      return delayed;
    });
    const checks = markdownFileLinkChecks(resolve);
    const shown = vi.fn(() => checks.verified.get(reference));
    const refresh = checks.refresh([reference, "missing.md"], shown);

    await started;
    expect(resolve.mock.calls).toEqual([[[reference, "missing.md"], { exact: true }], [["missing.md"]]]);
    expect(shown).toHaveReturnedWith(absolutePath);
    expect(checks.missing.has("missing.md")).toBe(false);
    finishSearch([]);
    await refresh;
    expect(checks.missing.has("missing.md")).toBe(true);
  });

  it("keeps the verified target available on remount during a slow recheck", async () => {
    let finish!: (files: ResolvedMarkdownFileLink[]) => void;
    const delayed = new Promise<ResolvedMarkdownFileLink[]>((resolve) => { finish = resolve; });
    const resolve = vi.fn().mockResolvedValueOnce([file]).mockReturnValueOnce(delayed);
    await markdownFileLinkChecks(resolve).refresh([reference]);

    const remounted = markdownFileLinkChecks(resolve);
    const recheck = remounted.refresh([reference]);
    expect(remounted.verified.get(reference)).toBe(absolutePath);
    expect(markdownFileLinkChecks(resolve).verified.get(reference)).toBe(absolutePath);
    finish([file]);
    await recheck;
    expect(remounted.verified.get(reference)).toBe(absolutePath);
  });

  it("shares pending checks when two mounted blocks refer to the same file", async () => {
    const resolve = vi.fn(async (paths: string[]) => paths.includes(reference) ? [file] : []);
    const checks = markdownFileLinkChecks(resolve);
    await Promise.all([checks.refresh([reference]), checks.refresh([reference, "missing.md"])]);
    expect(resolve.mock.calls).toEqual([[[reference]], [["missing.md"]]]);
    expect(checks.verified.get(reference)).toBe(absolutePath);
    expect(checks.verified.has("missing.md")).toBe(false);
  });

  it("clears a file that no longer resolves and isolates different chat resolvers", async () => {
    const resolve = vi.fn().mockResolvedValueOnce([file]).mockRejectedValueOnce(new Error("IPC unavailable")).mockResolvedValueOnce([]);
    const checks = markdownFileLinkChecks(resolve);
    await checks.refresh([reference]);
    const otherChat = markdownFileLinkChecks(async () => []);
    expect(otherChat.verified.has(reference)).toBe(false);
    await checks.refresh([reference]);
    expect(checks.verified.get(reference)).toBe(absolutePath);
    await checks.refresh([reference]);
    expect(checks.verified.has(reference)).toBe(false);
  });

  it("restores cached targets on a cold open before any probe answers", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    });
    vi.useFakeTimers();
    try {
      const scope = "D:/laji::run-1";
      await markdownFileLinkChecks(Object.assign(async () => [file], { scope })).refresh([reference]);
      await vi.advanceTimersByTimeAsync(300);
      expect(store.size).toBe(1);

      const resolve = vi.fn(async () => []);
      const cold = markdownFileLinkChecks(Object.assign(resolve, { scope }));
      expect(cold.verified.get(reference)).toBe(absolutePath);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("drops a cached target once the workspace stops resolving it", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    });
    vi.useFakeTimers();
    try {
      const scope = "D:/laji::run-1";
      await markdownFileLinkChecks(Object.assign(async () => [file], { scope })).refresh([reference]);
      await vi.advanceTimersByTimeAsync(300);

      const cold = markdownFileLinkChecks(Object.assign(async () => [], { scope }));
      expect(cold.verified.get(reference)).toBe(absolutePath);
      await cold.refresh([reference], () => {});
      expect(cold.verified.has(reference)).toBe(false);
      expect(cold.missing.has(reference)).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
