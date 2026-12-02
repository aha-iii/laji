// IDEA-style folder tree over changed-file paths (commit panel / git log details).

import { describe, expect, it } from "vitest";

import { buildFileTree, filesUnder } from "../src/renderer/git-file-tree";

describe("buildFileTree", () => {
  it("groups by top-level segment and flattens single-child folder chains", () => {
    const tree = buildFileTree([
      "src/server/recloud-one-webhost/src/main/java/A.java",
      "src/server/recloud-one-webhost/src/main/java/B.java",
      "src/server/recloud-one-webhost/src/test/java/C.java",
      "apps/laji-agent/src/renderer/app.css",
    ]);
    // Top level stays un-flattened (IDEA keeps the module as its own row).
    expect(tree.map((n) => n.label)).toEqual(["src", "apps"]);
    const src = tree[0];
    if (src === undefined) throw new Error("missing src node");
    expect(src.dir).toBe(true);
    // Chains of folders with a single folder child collapse into one label; the two
    // branches (main / test) stay separate rows one level down.
    expect(src.children.map((n) => n.label)).toEqual(["server/recloud-one-webhost/src"]);
    const inner = src.children[0];
    if (inner === undefined) throw new Error("missing inner node");
    expect(inner.children.map((n) => n.label)).toEqual(["main/java", "test/java"]);
    const main = inner.children[0];
    if (main === undefined) throw new Error("missing main node");
    expect(main.children.map((n) => n.label)).toEqual(["A.java", "B.java"]);
  });

  it("keeps root-level files as file rows and dirs as folder rows", () => {
    const tree = buildFileTree(["README.md", "docs/guide.md"]);
    expect(tree.map((n) => [n.label, n.dir])).toEqual([
      ["README.md", false],
      ["docs", true],
    ]);
    const docs = tree[1];
    if (docs === undefined) throw new Error("missing docs node");
    expect(docs.children.map((n) => n.label)).toEqual(["guide.md"]);
  });

  it("keeps a folder and a file sharing a name apart", () => {
    const tree = buildFileTree(["pkg/core.ts", "pkg/core.tsx"]);
    const pkg = tree[0];
    if (pkg === undefined) throw new Error("missing pkg node");
    expect(pkg.dir).toBe(true);
    expect(pkg.children.map((n) => n.label)).toEqual(["core.ts", "core.tsx"]);
  });

  it("filesUnder collects every nested path", () => {
    const tree = buildFileTree([
      "src/a.java",
      "src/main/java/B.java",
      "docs/x.md",
    ]);
    const src = tree[0];
    const docs = tree[1];
    if (src === undefined || docs === undefined) throw new Error("missing nodes");
    expect(filesUnder(src).sort()).toEqual(["src/a.java", "src/main/java/B.java"]);
    expect(filesUnder(docs)).toEqual(["docs/x.md"]);
  });
});
