// Loose path references from model prose: a conclusion table writes `run-activity.ts`
// next to a list of changed files, and that chip must still open something real.
// Kept out of files.test.ts so these cases don't inherit its temp-dir beforeEach
// (temp-dir I/O is pathologically slow in some sandboxes).
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { WorkspaceFiles, matchWorkspacePath } from "../src/main/files";

describe("matchWorkspacePath", () => {
  const listing = [
    "packages/laji-ui/src/run-activity.ts",
    "packages/laji-ui/src/share/run-activity.ts",
    "other/src/run-activity.ts",
    "packages/laji-ui/src/stream-tool-labels.ts",
    "packages/laji-client-core/test/args.test.ts",
    "packages/laji-client-core/src/shared/args.ts",
    "packages/laji-ui/src/i18n/zh-CN.ts",
  ];

  it("returns the exact path when it exists", () => {
    expect(matchWorkspacePath(listing, "packages/laji-ui/src/run-activity.ts")).toBe(
      "packages/laji-ui/src/run-activity.ts",
    );
  });

  it("resolves a partial path by unique suffix", () => {
    expect(matchWorkspacePath(listing, "src/i18n/zh-CN.ts")).toBe("packages/laji-ui/src/i18n/zh-CN.ts");
  });

  it("resolves a bare file name that is unique", () => {
    expect(matchWorkspacePath(listing, "stream-tool-labels.ts")).toBe("packages/laji-ui/src/stream-tool-labels.ts");
  });

  it("refuses an ambiguous bare name instead of opening the wrong file", () => {
    expect(matchWorkspacePath(listing, "run-activity.ts")).toBeNull();
  });

  it("refuses an ambiguous suffix too", () => {
    expect(matchWorkspacePath(listing, "src/run-activity.ts")).toBeNull();
  });

  it("still resolves a longer unique suffix of the same name", () => {
    expect(matchWorkspacePath(listing, "laji-ui/src/share/run-activity.ts")).toBe(
      "packages/laji-ui/src/share/run-activity.ts",
    );
  });

  it("normalizes Windows separators and a leading ./", () => {
    expect(matchWorkspacePath(listing, ".\\packages\\laji-ui\\src\\stream-tool-labels.ts")).toBe(
      "packages/laji-ui/src/stream-tool-labels.ts",
    );
  });

  it("returns null for names that are nowhere or empty", () => {
    expect(matchWorkspacePath(listing, "does-not-exist.ts")).toBeNull();
    expect(matchWorkspacePath(listing, "")).toBeNull();
  });
});

describe("WorkspaceFiles.matchFile", () => {
  /** Fixture inside the repo: some sandboxes make %TEMP% deletes hang for seconds. */
  const fixture = path.resolve(__dirname, ".match-file-fixture");

  beforeEach(() => {
    fs.mkdirSync(path.join(fixture, "src", "nested"), { recursive: true });
    fs.writeFileSync(path.join(fixture, "src", "nested", "only-here.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(fixture, "src", "shared-name.ts"), "export const y = 1;\n");
    fs.writeFileSync(path.join(fixture, ".gitignore"), "ignored.ts\n");
    fs.writeFileSync(path.join(fixture, "ignored.ts"), "// noise\n");
  });

  it("resolves unique names from the real listing and skips ignored files", async () => {
    const files = new WorkspaceFiles();
    expect(await files.matchFile(fixture, "only-here.ts")).toBe("src/nested/only-here.ts");
    expect(await files.matchFile(fixture, "ignored.ts")).toBeNull();
    expect(await files.matchFile(fixture, "src/shared-name.ts")).toBe("src/shared-name.ts");
    expect(await files.matchFile(fixture, "nowhere.ts")).toBeNull();
  });
});
