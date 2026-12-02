// Timeline disk cache must not embed raw workspace paths (Windows drive letters).

import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";

import { TimelineCacheStore } from "../src/main/timeline/timeline-cache";

describe("TimelineCacheStore", () => {
  it("writes under a hashed workspace dir on Windows-style paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      const store = new TimelineCacheStore(root);
      const ws = "D:\\workspace\\one\\samples\\dev-platform-examples";
      await store.write(ws, "run-abc", EMPTY_CONVERSATION);

      const entries = await readFile(
        path.join(
          root,
          ...(await (async () => {
            const { readdir } = await import("node:fs/promises");
            const dirs = await readdir(root);
            expect(dirs).toHaveLength(1);
            expect(dirs[0]).toMatch(/^[a-f0-9]{32}$/);
            return [dirs[0]!, "run-abc.json"];
          })()),
        ),
        "utf8",
      );
      const record = JSON.parse(entries) as { workspaceKey: string };
      expect(record.workspaceKey).toBe("d:/workspace/one/samples/dev-platform-examples");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("survives many concurrent writes to the same session file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      const store = new TimelineCacheStore(root);
      const ws = "d:/workspace/one/samples/dev-platform-examples";
      const writes = Array.from({ length: 24 }, (_, i) =>
        store.write(ws, "8956e392-b132-47d4-8b23-8f06bb2513ad", {
          runs: [
            {
              runId: "8956e392-b132-47d4-8b23-8f06bb2513ad",
              prompt: `turn ${i}`,
              parentRunId: null,
              mode: "ask",
              modelId: "",
              explicitPaths: [],
              openFilesCount: 0,
              selection: null,
              createdAtMs: i,
              replay: false,
              status: "executing",
              items: [],
              lastSeq: i,
            },
          ],
        }),
      );
      await expect(Promise.all(writes)).resolves.toBeDefined();
      const record = await store.read(ws, "8956e392-b132-47d4-8b23-8f06bb2513ad");
      expect(record?.conversation.runs[0]?.lastSeq).toBe(23);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes workspace paths before hashing so D: and d:/ share one cache dir", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      const store = new TimelineCacheStore(root);
      await store.write("D:\\ws\\proj", "run-1", EMPTY_CONVERSATION);
      await store.write("d:/ws/proj", "run-2", EMPTY_CONVERSATION);
      const { readdir } = await import("node:fs/promises");
      const dirs = await readdir(root);
      expect(dirs).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
