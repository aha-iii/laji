// Timeline disk cache: hashed workspace dirs, and the rule that a write may not make the file
// poorer than it already is.
//
// A reopened session starts from the daemon's summary-only state: finished turns come back as
// `replay` rows with no content. Writing that state verbatim used to shrink the file earlier runs
// had filled in, so every open re-read the whole session from `run_events` and the pane grew turn
// by turn instead of painting what was already known.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import type { ConversationState } from "@laji/client-core/shared/model";

import { TimelineCacheStore } from "../src/main/timeline/timeline-cache";

type RunRow = ConversationState["runs"][number];

describe("TimelineCacheStore", () => {
  it("writes under a hashed workspace dir on Windows-style paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      const store = new TimelineCacheStore(root);
      const ws = "D:\\workspace\\one\\samples\\dev-platform-examples";
      await store.write(ws, "run-abc", EMPTY_CONVERSATION);

      const { readdir } = await import("node:fs/promises");
      const dirs = await readdir(root);
      expect(dirs).toHaveLength(1);
      expect(dirs[0]).toMatch(/^[a-f0-9]{32}$/);
      const entries = await readFile(path.join(root, dirs[0]!, "run-abc.json"), "utf8");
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
            } as unknown as RunRow,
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

describe("TimelineCacheStore content retention", () => {
  const WS = "d:/workspace/one/samples/dev-platform-examples";
  const SESSION = "b31f0000-0000-4000-8000-000000000001";

  /** Minimal run row: the store only reads `replay`/`status`/`items`/`lastSeq` + the carried display fields. */
  function turn(next: {
    replay: boolean;
    status: "completed" | "executing";
    lastSeq: number;
    items?: RunRow["items"];
    explicitPaths?: string[];
  }): RunRow {
    const rows = next.items ?? [
      {
        kind: "modelFallback",
        id: "i1",
        fromProfile: "a",
        toProfile: "b",
        fromModel: "m1",
        toModel: "m2",
        reason: "test",
      },
    ];
    return {
      runId: SESSION,
      prompt: "turn",
      parentRunId: null,
      mode: "ask",
      modelId: "",
      explicitPaths: next.explicitPaths ?? [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 1,
      replay: next.replay,
      status: next.status,
      items: rows,
      lastSeq: next.lastSeq,
    } as unknown as RunRow;
  }

  async function withStore(run: (store: TimelineCacheStore) => Promise<void>): Promise<void> {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      await run(new TimelineCacheStore(root));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  /** Poor shape a reopen starts from: the row exists, its rows have not been read. */
  const seeded = { replay: true, status: "completed" as const, lastSeq: 0, items: [] as RunRow["items"] };
  /** What a previous run had read for the same turn: rows at a known seq. */
  const rich = { replay: true, status: "completed" as const, lastSeq: 42 };

  it("keeps rows an earlier write read when a summary-only state arrives", async () => {
    await withStore(async (store) => {
      await store.write(WS, SESSION, { runs: [turn({ ...rich })] });
      await store.write(WS, SESSION, { runs: [turn({ ...seeded })] });

      const record = await store.read(WS, SESSION);
      expect(record?.conversation.runs[0]?.lastSeq).toBe(42);
      expect(record?.conversation.runs[0]?.items).toHaveLength(1);
    });
  });

  it("keeps carrying the rows across repeated summary-only writes", async () => {
    await withStore(async (store) => {
      await store.write(WS, SESSION, { runs: [turn({ ...rich })] });
      for (let i = 0; i < 3; i += 1) await store.write(WS, SESSION, { runs: [turn({ ...seeded })] });

      const record = await store.read(WS, SESSION);
      expect(record?.conversation.runs[0]?.items).toHaveLength(1);
      expect(record?.conversation.runs[0]?.lastSeq).toBe(42);
    });
  });

  it("lets the state that read the turn itself win over carried rows", async () => {
    await withStore(async (store) => {
      await store.write(WS, SESSION, { runs: [turn({ ...rich })] });
      await store.write(WS, SESSION, { runs: [turn({ ...seeded, lastSeq: 100 })] });

      const record = await store.read(WS, SESSION);
      expect(record?.conversation.runs[0]?.lastSeq).toBe(100);
      expect(record?.conversation.runs[0]?.items).toHaveLength(0);
    });
  });

  it("carries a finished turn's attachment paths, not just its rows", async () => {
    await withStore(async (store) => {
      const shot = [".laji/paste/image-15.png"];
      await store.write(WS, SESSION, { runs: [turn({ ...rich, explicitPaths: shot })] });
      await store.write(WS, SESSION, { runs: [turn({ ...seeded })] });

      // 只搬 items/lastSeq 时，重开会话里那轮就只剩文字：`RunSummary` 不带附件，而重放的
      // `media_attached` 又被搬过来的 `lastSeq` 按 seq 去重挡掉。
      const record = await store.read(WS, SESSION);
      expect(record?.conversation.runs[0]?.explicitPaths).toEqual(shot);
    });
  });

  it("rejects a v1 file so its attachment-less rows are re-read from the daemon", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nerve-timeline-cache-"));
    try {
      const store = new TimelineCacheStore(root);
      await store.write(WS, SESSION, { runs: [turn({ ...rich })] });

      const { readdir, readFile, writeFile } = await import("node:fs/promises");
      const dir = (await readdir(root))[0]!;
      const file = path.join(root, dir, `${SESSION}.json`);
      const doc = JSON.parse(await readFile(file, "utf8")) as { version: number };
      expect(doc.version).toBe(2);
      await writeFile(file, JSON.stringify({ ...doc, version: 1 }), "utf8");

      await expect(store.read(WS, SESSION)).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never fills rows into a turn that is not finished", async () => {    await withStore(async (store) => {
      await store.write(WS, SESSION, { runs: [turn({ ...rich })] });
      await store.write(WS, SESSION, {
        runs: [turn({ replay: false, status: "executing", lastSeq: 0, items: [] })],
      });

      const record = await store.read(WS, SESSION);
      expect(record?.conversation.runs[0]?.items).toHaveLength(0);
      expect(record?.conversation.runs[0]?.lastSeq).toBe(0);
    });
  });
});
