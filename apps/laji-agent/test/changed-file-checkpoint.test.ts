import { describe, expect, it } from "vitest";

import { findChangedFileCheckpoint, posixRel, runChangesOf, type RunChangesSource } from "../src/main/changed-file-checkpoint";

function change(path: string, kind: "created" | "modified" = "modified") {
  return { path, kind, addedLines: 3, removedLines: 1, previousPath: "" };
}

function filesChangedItem(checkpointId: string, paths: string[]) {
  return {
    kind: "filesChanged" as const,
    id: `fc-${checkpointId}`,
    checkpointId,
    files: paths.map((p) => change(p)),
    isSummary: false,
  };
}

function run(opts: {
  runId: string;
  changes?: { checkpointId: string; files: ReturnType<typeof change>[] } | null;
  items?: ReturnType<typeof filesChangedItem>[];
}): RunChangesSource {
  return {
    runId: opts.runId,
    changes: opts.changes ?? null,
    items: opts.items ?? [],
  } as unknown as RunChangesSource;
}

describe("posixRel", () => {
  it("normalizes backslashes and a leading ./", () => {
    expect(posixRel("src\\main\\java\\App.java")).toBe("src/main/java/App.java");
    expect(posixRel("./src/App.java")).toBe("src/App.java");
  });
});

describe("runChangesOf", () => {
  it("prefers the daemon summary when present", () => {
    const r = run({ runId: "r1", changes: { checkpointId: "c1", files: [change("a.ts")] } });
    expect(runChangesOf(r)?.checkpointId).toBe("c1");
  });

  it("rolls up per-call rows when the summary never arrived (cancelled/failed run)", () => {
    const r = run({
      runId: "r1",
      items: [filesChangedItem("c1", ["a.ts"]), filesChangedItem("c2", ["a.ts", "b.ts"])],
    });
    const changes = runChangesOf(r);
    expect(changes?.checkpointId).toBe("c2");
    expect(changes?.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
    // Line counts accumulate across rows, as the card shows them.
    expect(changes?.files[0]?.addedLines).toBe(6);
  });

  it("returns null for a run that changed nothing", () => {
    expect(runChangesOf(run({ runId: "r1" }))).toBeNull();
    expect(runChangesOf(undefined)).toBeNull();
  });
});

describe("findChangedFileCheckpoint", () => {
  it("finds the checkpoint of the newest run that reported the path", () => {
    const runs = [
      run({ runId: "old", changes: { checkpointId: "c-old", files: [change("a.ts")] } }),
      run({ runId: "new", changes: { checkpointId: "c-new", files: [change("a.ts")] } }),
    ];
    expect(findChangedFileCheckpoint(runs, "a.ts")).toEqual({ runId: "new", checkpointId: "c-new" });
  });

  it("finds it through rolled-up rows when run.changes is null (the cancelled-run case)", () => {
    const runs = [run({ runId: "cancelled", items: [filesChangedItem("c-cancel", ["src/DownloadFile.java"])] })];
    expect(findChangedFileCheckpoint(runs, "src/DownloadFile.java")).toEqual({
      runId: "cancelled",
      checkpointId: "c-cancel",
    });
  });

  it("matches across path separators and case drift", () => {
    const runs = [
      run({
        runId: "r1",
        items: [filesChangedItem("c1", ["src\\main\\java\\DownloadFile.java"])],
      }),
    ];
    expect(findChangedFileCheckpoint(runs, "src/main/java/DownloadFile.java")?.checkpointId).toBe("c1");
    expect(findChangedFileCheckpoint(runs, "SRC/main/java/downloadfile.java")?.checkpointId).toBe("c1");
  });

  it("returns null when no run touched the path", () => {
    const runs = [run({ runId: "r1", changes: { checkpointId: "c1", files: [change("b.ts")] } })];
    expect(findChangedFileCheckpoint(runs, "a.ts")).toBeNull();
  });

  it("skips runs whose change list carries no checkpoint id", () => {
    const runs = [run({ runId: "r1", items: [filesChangedItem("", ["a.ts"])] })];
    expect(findChangedFileCheckpoint(runs, "a.ts")).toBeNull();
  });
});
