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

// The reported bug (bug4): a conclusion wrote `rev-1/decision-backlog.md`, the pipeline had
// written it into a per-session output directory, and clicking the chip opened
// `<root>/rev-1/decision-backlog.md` → ENOENT. Every session repeats the same `rev-1/` tree,
// so a unique-suffix match is null by construction and session output is usually gitignored.
describe("WorkspaceFiles.matchFileLoose", () => {
  const fixture = path.resolve(__dirname, ".session-output-fixture");
  const sessionDir = (id: string) => path.join(fixture, "output", "sessions", id);

  beforeEach(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.mkdirSync(path.join(fixture, "output", "sessions"), { recursive: true });
    // Session output is the project's own artifact tree, so it is ignored by git.
    fs.writeFileSync(path.join(fixture, ".gitignore"), "output/\n");
    for (const [id, mtime] of [
      ["SESSION-CP_013-20261101", 1_700_000_000],
      ["SESSION-CP_014-20261119", 1_700_100_000],
    ] as const) {
      const dir = path.join(sessionDir(id), "rev-1");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "decision-backlog.md"), `# ${id}\n`);
      fs.writeFileSync(path.join(sessionDir(id), "session.json"), "{}\n");
      fs.utimesSync(path.join(dir, "decision-backlog.md"), mtime, mtime);
    }
  });

  it("explains the bug: the strict path is ambiguous and never on disk literally", async () => {
    const files = new WorkspaceFiles();
    const { files: listing } = await files.listFiles(fixture);
    expect(listing.some((f) => f.endsWith("rev-1/decision-backlog.md"))).toBe(false);
    expect(matchWorkspacePath([...listing, "a/rev-1/decision-backlog.md", "b/rev-1/decision-backlog.md"], "rev-1/decision-backlog.md")).toBeNull();
    expect(await files.matchFile(fixture, "rev-1/decision-backlog.md")).toBeNull();
  });

  it("resolves against the directory the conversation was writing into", async () => {
    const files = new WorkspaceFiles();
    const older = await files.matchFileLoose(fixture, "rev-1/decision-backlog.md", [
      "output/sessions/SESSION-CP_013-20261101/session.json",
    ]);
    expect(older).toBe("output/sessions/SESSION-CP_013-20261101/rev-1/decision-backlog.md");
    const newer = await files.matchFileLoose(fixture, "rev-1/decision-backlog.md", [
      sessionDir("SESSION-CP_014-20261119"),
    ]);
    expect(newer).toBe("output/sessions/SESSION-CP_014-20261119/rev-1/decision-backlog.md");
  });

  it("falls back to the newest copy when no anchor matches", async () => {
    const files = new WorkspaceFiles();
    expect(await files.matchFileLoose(fixture, "rev-1/decision-backlog.md")).toBe(
      "output/sessions/SESSION-CP_014-20261119/rev-1/decision-backlog.md",
    );
  });

  it("bridges a path whose middle the prose dropped", async () => {
    fs.mkdirSync(path.join(sessionDir("SESSION-CP_014-20261119"), "reports", "rev-1"), { recursive: true });
    const moved = path.join(sessionDir("SESSION-CP_014-20261119"), "reports", "rev-1", "decision-backlog.md");
    fs.writeFileSync(moved, "# moved\n");
    fs.utimesSync(moved, 1_700_200_000, 1_700_200_000);
    const files = new WorkspaceFiles();
    expect(await files.matchFileLoose(fixture, "rev-1/decision-backlog.md", [])).toBe(
      "output/sessions/SESSION-CP_014-20261119/reports/rev-1/decision-backlog.md",
    );
  });

  it("ignores anchors that escape the workspace and needles that are not paths", async () => {
    const files = new WorkspaceFiles();
    expect(await files.matchFileLoose(fixture, "../../../etc/passwd", [fixture])).toBeNull();
    expect(await files.matchFileLoose(fixture, "", [fixture])).toBeNull();
  });
});
