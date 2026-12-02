import { describe, expect, it } from "vitest";

import { fuzzyScore, rankFiles } from "../src/shared/file-search";

const PATHS = [
  "src/main/daemon.ts",
  "src/main/index.ts",
  "src/renderer/App.tsx",
  "src/renderer/components/Sidebar.tsx",
  "src/shared/desktop-messages.ts",
  "test/state.test.ts",
  "package.json",
];

describe("fuzzyScore", () => {
  it("matches subsequences case-insensitively and rejects non-matches", () => {
    expect(fuzzyScore("dmn", "src/main/daemon.ts")).not.toBeNull();
    expect(fuzzyScore("DAEMON", "src/main/daemon.ts")).not.toBeNull();
    expect(fuzzyScore("zzz", "src/main/daemon.ts")).toBeNull();
    expect(fuzzyScore("", "anything")).toBe(0);
  });

  it("ranks an exact basename highest", () => {
    const exact = fuzzyScore("app.tsx", "src/renderer/App.tsx");
    const partial = fuzzyScore("app.tsx", "src/renderer/components/AppShell.tsx");
    expect(exact).not.toBeNull();
    expect(partial).not.toBeNull();
    expect(exact!).toBeGreaterThan(partial!);
  });

  it("prefers basename hits over directory hits", () => {
    const inBasename = fuzzyScore("side", "src/renderer/components/Sidebar.tsx");
    const inDirectory = fuzzyScore("side", "sidebar/x/y/other.ts");
    expect(inBasename!).toBeGreaterThan(inDirectory!);
  });

  it("prefers shorter paths for the same hits", () => {
    const short = fuzzyScore("index", "src/index.ts");
    const long = fuzzyScore("index", "src/a/b/c/d/e/index.ts");
    expect(short!).toBeGreaterThan(long!);
  });
});

describe("rankFiles", () => {
  it("returns the best matches first and honours the limit", () => {
    const res = rankFiles(PATHS, "sidebar", 3);
    expect(res).toHaveLength(1);
    expect(res[0]?.path).toBe("src/renderer/components/Sidebar.tsx");

    const many = rankFiles(PATHS, "ts", 2);
    expect(many).toHaveLength(2);
  });

  it("drops non-matching paths and tolerates a zero limit", () => {
    expect(rankFiles(PATHS, "qqqq", 10)).toEqual([]);
    expect(rankFiles(PATHS, "ts", 0)).toEqual([]);
    expect(rankFiles(PATHS, "ts", -5)).toEqual([]);
  });

  it("is stable for equal scores (shorter, then lexicographic)", () => {
    const res = rankFiles(["b/x.ts", "a/x.ts", "aa/x.ts"], "x.ts", 3);
    expect(res.map((r) => r.path)).toEqual(["a/x.ts", "b/x.ts", "aa/x.ts"]);
  });
});
