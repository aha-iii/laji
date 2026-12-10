import { describe, expect, it } from "vitest";

import type { FileChange } from "../src/shared/events";
import { reviewPathsFromFiles } from "../../../packages/laji-ui/src/components/StreamRunChanges";

function file(path: string, kind: FileChange["kind"] = "modified"): FileChange {
  return { path, kind, addedLines: 1, removedLines: 0, previousPath: "" };
}

describe("reviewPathsFromFiles", () => {
  it("skips deleted paths when other files can be reviewed", () => {
    expect(reviewPathsFromFiles([file("a.ts"), file("b.ts", "deleted")])).toEqual(["a.ts"]);
  });

  it("falls back to deleted paths when nothing else changed", () => {
    expect(reviewPathsFromFiles([file("gone.ts", "deleted")])).toEqual(["gone.ts"]);
  });
});
