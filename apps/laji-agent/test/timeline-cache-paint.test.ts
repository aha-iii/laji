// 打开会话时的首屏顺序：磁盘缓存里的行必须在 daemon 的「空壳种子帧」之前上屏，并且种子帧覆盖
// 之后还要留住。实测（main.log）种子帧 + 首次读只要十几毫秒，而缓存要等一次读盘——竞速必输，
// 所以只能靠「先等缓存 → 再让种子帧进来 → 再贴一次」。这些用例把这条链路钉住。

import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";

import { SessionRegistry } from "../src/main/timeline/session-registry";
import { TimelineCacheStore } from "../src/main/timeline/timeline-cache";
import { TimelineController } from "../src/main/timeline/timeline-controller";
import { workspaceKey } from "../src/shared/run-list";

type RunRow = ConversationState["runs"][number];

const ROOT = "aaaaaaaa-0000-4000-8000-000000000001";
const CHILD = "bbbbbbbb-0000-4000-8000-000000000002";
const WS = "d:/workspace/one/proj";
const DEFAULTS = { mode: "auto" as const, modelId: null };

function row(runId: string, next: { items?: RunRow["items"]; lastSeq?: number; parentRunId?: string | null } = {}): RunRow {
  return {
    runId,
    prompt: `turn ${runId.slice(0, 4)}`,
    parentRunId: next.parentRunId ?? null,
    mode: "auto",
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: true,
    status: "completed",
    items: next.items ?? [],
    lastSeq: next.lastSeq ?? 0,
  } as unknown as RunRow;
}

function item(id: string) {
  return {
    kind: "modelFallback",
    id,
    fromProfile: "a",
    toProfile: "b",
    fromModel: "m1",
    toModel: "m2",
    reason: "test",
  } as unknown as RunRow["items"][number];
}

describe("SessionRegistry.paintCache", () => {
  const cached: ConversationState = {
    runs: [
      row(ROOT, { items: [item("r1"), item("r2")], lastSeq: 40 }),
      row(CHILD, { items: [item("c1")], lastSeq: 9, parentRunId: ROOT }),
    ],
  };

  it("fills turns the daemon skeleton left empty, newest session untouched otherwise", () => {
    const registry = new SessionRegistry();
    const painted = registry.paintCache(ROOT, WS, cached, DEFAULTS);

    expect(painted).not.toBeNull();
    expect(painted!.fromCache).toBe(true);
    expect(painted!.loadState).toBe("loading");
    expect(painted!.conversation.runs.map((r) => r.items.length)).toEqual([2, 1]);
    expect(painted!.conversation.runs[0]?.lastSeq).toBe(40);
  });

  it("merges into an entry that already carries the daemon seed instead of refusing", () => {
    const registry = new SessionRegistry();
    // 打开时先出现的正是这一帧：轮次齐全、一行都没有。
    registry.commitDaemonLoad(
      ROOT,
      WS,
      { conversation: { runs: [row(ROOT), row(CHILD, { parentRunId: ROOT })] }, parentRunId: CHILD },
      DEFAULTS,
    );

    const painted = registry.paintCache(ROOT, WS, cached, DEFAULTS);

    expect(painted).not.toBeNull();
    expect(painted!.conversation.runs.map((r) => r.items.length)).toEqual([2, 1]);
  });

  it("never overwrites a turn that already has rows", () => {
    const registry = new SessionRegistry();
    registry.commitDaemonLoad(
      ROOT,
      WS,
      {
        conversation: {
          runs: [row(ROOT, { items: [item("fresh")], lastSeq: 99 }), row(CHILD, { parentRunId: ROOT })],
        },
        parentRunId: CHILD,
      },
      DEFAULTS,
    );

    const painted = registry.paintCache(ROOT, WS, cached, DEFAULTS);

    // 只有还没读到行的那一轮被补上；已有行的一轮一个字不动。
    expect(painted!.conversation.runs[0]?.items).toHaveLength(1);
    expect(painted!.conversation.runs[0]?.lastSeq).toBe(99);
    expect(painted!.conversation.runs[1]?.items).toHaveLength(1);
  });

  it("carries the run-level state the seeded cursor would otherwise strand", () => {
    // 实测现象：撤销后卡片显示「已撤销」，点进别的会话再回来就变回未撤销。因为水位（lastSeq）被
    // 从缓存贴回，L0 回放里的 `CheckpointRestored` 被 `ev.seq <= lastSeq` 全丢掉，而 `restored` /
    // `changes` 只存在于那条事件里——不跟着贴回来就永久丢失。
    const registry = new SessionRegistry();
    registry.commitDaemonLoad(
      ROOT,
      WS,
      { conversation: { runs: [row(ROOT), row(CHILD, { parentRunId: ROOT })] }, parentRunId: CHILD },
      DEFAULTS,
    );
    const rolledBack: ConversationState = {
      runs: [
        {
          ...row(ROOT, { items: [item("r1")], lastSeq: 40 }),
          changes: { checkpointId: "cp-1", files: [] },
          restored: { checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 0 },
        } as RunRow,
      ],
    };

    const painted = registry.paintCache(ROOT, WS, rolledBack, DEFAULTS);

    expect(painted!.conversation.runs[0]?.lastSeq).toBe(40);
    expect(painted!.conversation.runs[0]?.restored).toEqual({ checkpointId: "cp-1", undoCheckpointId: "undo-1", failed: 0 });
    expect(painted!.conversation.runs[0]?.changes?.checkpointId).toBe("cp-1");
  });

  it("drops the oldest rows when the cached content exceeds the budget", () => {
    // 不压预算的后果是实测过的：一帧 100 MB 的快照，序列化+解析好几秒，屏幕上看就是「历史没出来」。
    const registry = new SessionRegistry();
    const huge = "x".repeat(9 * 1024 * 1024);
    const painted = registry.paintCache(
      ROOT,
      WS,
      {
        runs: [
          row(ROOT, { items: [{ ...item("old"), reason: huge } as RunRow["items"][number]], lastSeq: 40 }),
          row(CHILD, { items: [item("c1")], lastSeq: 9, parentRunId: ROOT }),
        ],
      },
      DEFAULTS,
    );

    // 新的那轮留住，超预算的那轮回到「没读」，交给 daemon 按需补。
    expect(painted!.conversation.runs[1]?.items).toHaveLength(1);
    expect(painted!.conversation.runs[0]?.items).toHaveLength(0);
    expect(painted!.conversation.runs[0]?.lastSeq).toBe(0);
  });

  it("returns null when it filled nothing, or the rows belong to another session", () => {
    const registry = new SessionRegistry();
    registry.commitDaemonLoad(
      ROOT,
      WS,
      {
        conversation: {
          runs: [
            row(ROOT, { items: [item("a")], lastSeq: 5 }),
            row(CHILD, { items: [item("b")], lastSeq: 5, parentRunId: ROOT }),
          ],
        },
        parentRunId: CHILD,
      },
      DEFAULTS,
    );

    expect(registry.paintCache(ROOT, WS, cached, DEFAULTS)).toBeNull();
    expect(registry.paintCache("cccccccc-0000-4000-8000-000000000003", WS, cached, DEFAULTS)).toBeNull();
  });
});

describe("display paths survive the seed frame", () => {
  // 附件路径只活得住两处：本地态与磁盘缓存。daemon 的 `runMetaFromSummary` 一律填 `explicitPaths: []`，
  // 能补回它们的只有该轮自己的 `mediaAttached` 回放——而历史是懒回放的，开屏只订最新一轮。
  // 不把 meta 接过来，开屏就是「图先出现、种子帧一到就没了」。
  const shot = [".laji/paste/clip-1.png", ".laji/paste/ ref.md"];
  const cached: ConversationState = {
    runs: [
      { ...row(ROOT, { items: [item("r1")], lastSeq: 40 }), explicitPaths: shot },
      row(CHILD, { items: [item("c1")], lastSeq: 9, parentRunId: ROOT }),
    ],
  };

  it("keeps cached attachments when the daemon skeleton replaces the conversation", () => {
    const registry = new SessionRegistry();
    registry.commitDaemonLoad(
      ROOT,
      WS,
      { conversation: { runs: [row(ROOT), row(CHILD, { parentRunId: ROOT })] }, parentRunId: null },
      DEFAULTS,
    );
    expect(registry.get(ROOT)?.conversation.runs[0]?.explicitPaths).toEqual([]);

    const painted = registry.paintCache(ROOT, WS, cached, DEFAULTS);
    expect(painted?.conversation.runs[0]?.explicitPaths).toEqual(shot);

    // 再落一次种子帧（例如重新激活）：路径不能因为反方向合并而丢掉。
    registry.commitDaemonLoad(
      ROOT,
      WS,
      { conversation: { runs: [row(ROOT), row(CHILD, { parentRunId: ROOT })] }, parentRunId: null },
      DEFAULTS,
    );
    expect(registry.get(ROOT)?.conversation.runs[0]?.explicitPaths).toEqual(shot);
  });
});

describe("TimelineController cache-first activation", () => {
  function summary(runId: string, parentRunId: string) {
    return {
      run_id: runId,
      workspace_root: WS,
      status: "RUN_STATUS_COMPLETED",
      created_at_ms: 1,
      user_prompt: `turn ${runId.slice(0, 4)}`,
      parent_run_id: parentRunId,
    };
  }

  it("posts cached rows before the daemon skeleton frame and keeps them after it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "nerve-cache-first-"));
    try {
      const store = new TimelineCacheStore(dir);
      await store.write(workspaceKey(WS), ROOT, {
        runs: [
          row(ROOT, { items: [item("r1"), item("r2")], lastSeq: 40 }),
          row(CHILD, { items: [item("c1")], lastSeq: 9, parentRunId: ROOT }),
        ],
      });

      const posted: HostToWebview[] = [];
      const client = {
        listRuns: async () => [summary(ROOT, ""), summary(CHILD, ROOT)],
        getRun: async () => null,
      } as never;
      const controller = new TimelineController({
        host: { post: (msg) => posted.push(msg) },
        log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
        ensureClient: async () => client,
        defaults: () => DEFAULTS,
        cache: store,
      });

      await controller.activate(ROOT, WS);

      const snapshots = posted
        .filter((m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot")
        .map((m) => ({
          origin: m.sessionView?.origin,
          rows: m.conversation.runs.map((r) => r.items.length),
        }));

      const firstWithRows = snapshots.findIndex((s) => s.rows.some((n) => n > 0));
      // daemon 的种子帧：轮次齐全、一行都没有——它就是屏幕上「空历史」的来源。
      const seed = snapshots.findIndex((s) => s.rows.length === 2 && s.rows.every((n) => n === 0));

      expect(seed).toBeGreaterThanOrEqual(0);
      expect(firstWithRows).toBeGreaterThanOrEqual(0);
      expect(firstWithRows).toBeLessThan(seed);
      // 缓存帧是乐观首屏：必须带 cache 来源，不能装作真数据。
      expect(snapshots[firstWithRows]!.origin).toBe("cache");
      // 种子帧之后还要再贴一次，否则屏幕又变回空历史。
      expect(snapshots.slice(seed + 1).some((s) => s.rows.some((n) => n > 0))).toBe(true);
      expect(controller.conversation.runs.some((r) => r.items.length > 0)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
