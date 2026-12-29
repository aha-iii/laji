// Content-root grouping: the module header row must show the module basename
// (bold) + the repo-relative path (grey hint) — never the same full path twice.
// Regression: name used to carry the full root path, so narrow panes rendered
// "src/server/recloud-one-s…" + grey "src/server/recloud-one-sdk" + a wrapped count.

import { describe, expect, it } from "vitest";

import { groupFilesByRoots } from "../src/renderer/git-content-roots";

describe("groupFilesByRoots", () => {
  it("names a content-root group by the module basename, hint keeps the path", () => {
    const groups = groupFilesByRoots(
      ["src/server/recloud-one-sdk/src/main/java/A.java", "src/server/recloud-one-sdk/src/main/java/B.java"],
      ["src/server/recloud-one-sdk"],
      "workspace-name",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.name).toBe("recloud-one-sdk");
    expect(groups[0]?.hint).toBe("src/server/recloud-one-sdk");
    expect(groups[0]?.root).toBe("src/server/recloud-one-sdk");
    expect(groups[0]?.files).toHaveLength(2);
  });

  it("never renders name and hint as the same text (duplication regression)", () => {
    const groups = groupFilesByRoots(
      ["src/server/recloud-one-sdk-jcy/src/A.java"],
      ["src/server/recloud-one-sdk-jcy"],
      "workspace-name",
    );
    for (const g of groups) {
      if (g.hint !== "") expect(g.name).not.toBe(g.hint);
    }
  });

  it("leftover files fall under the repo-root group named after the workspace", () => {
    const groups = groupFilesByRoots([".gitignore", "README.md"], [], "recloud-platform");
    expect(groups).toHaveLength(1);
    expect(groups[0]?.name).toBe("recloud-platform");
    expect(groups[0]?.hint).toBe("");
    expect(groups[0]?.root).toBe("");
  });

  it("splits multiple roots and sorts the repo-root group last", () => {
    const groups = groupFilesByRoots(
      [
        "src/server/recloud-one-sdk/src/A.java",
        "src/server/recloud-one-sdk-jcy/src/B.java",
        ".gitignore",
      ],
      ["src/server/recloud-one-sdk", "src/server/recloud-one-sdk-jcy"],
      "recloud-platform",
    );
    expect(groups.map((g) => g.name)).toEqual(["recloud-one-sdk", "recloud-one-sdk-jcy", "recloud-platform"]);
    expect(groups[2]?.root).toBe("");
  });
});
