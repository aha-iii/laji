import { describe, expect, it } from "vitest";

import type { ConversationState, RunItem, RunView } from "@laji/client-core/shared/model";
import { TimelineController } from "../src/main/timeline/timeline-controller";
import { readyFrame, type SessionFrame } from "../src/main/timeline/contract";

/**
 * 相同帧去重的护栏测试。
 *
 * 真机日志里同一个 5.95 MB 的快照被连发 5 次、8.07 MB 的 4 次，而每次都要重新序列化 + 结构化克隆，
 * 且渲染端每接一帧就要重渲整条时间线（7000 行时约 1.3s）。去重本身很划算，但**吞掉一帧渲染端
 * 真正需要的快照就是白屏**，所以这里钉住不能去重的情形。
 *
 * 2026-11-02/03 的日志补上了一课：30 小时里 20550 次 `postFrame` 只有 12 次被去重，因为「带 pages
 * 的帧」整个被排除在外——而大会话恒带 pages（items=1389 / 1.87 MB / pages=4）。现在去重键在序列化
 * 之前用 O(轮数) 的内容指纹算，pages 不再免检，靠 `invalidateFrameDedupe()` 覆盖渲染端重载。
 */
function item(i: number): RunItem {
  return { kind: "reasoning", id: `think-${i}`, text: `t${i}`, startedAtMs: i } as RunItem;
}

function run(runId: string, items: RunItem[]): RunView {
  return {
    runId,
    parentRunId: null,
    prompt: "task",
    mode: "auto",
    modelId: "m",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: false,
    status: "completed",
    items,
    metrics: null,
    error: null,
    lastSeq: items.length,
    endedAtMs: 2,
    streamError: null,
    mirrorDesynced: false,
    changes: null,
    restored: null,
    todos: [],
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
  };
}

function controller(opts: { lazy?: boolean } = {}): {
  posts: unknown[];
  post: (frame: SessionFrame, opts?: { resetSession?: boolean }) => void;
  ctrl: TimelineController;
} {
  const posts: unknown[] = [];
  const ctrl = new TimelineController({
    host: { post: (msg) => posts.push(msg) },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ensureClient: () => Promise.reject(new Error("not used")),
    defaults: () => ({ mode: "auto", modelId: null }),
    lazyHistory: () => opts.lazy === true,
  });
  return {
    posts,
    ctrl,
    post: (frame, opts) => ctrl.postFrame(frame, opts ?? {}),
  };
}

function snapshotCount(posts: unknown[]): number {
  return posts.filter((p) => (p as { type: string }).type === "snapshot").length;
}

/** 最后一帧快照（页消息在快照之后发出，所以不能直接取 `posts.at(-1)`）。 */
function lastSnapshot(posts: unknown[]): { conversation: ConversationState; itemsOmitted?: string[] } {
  const snaps = posts.filter((p) => (p as { type: string }).type === "snapshot");
  return snaps.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
}

describe("timeline duplicate frame guard", () => {
  const conv: ConversationState = { runs: [run("R1", [item(1), item(2)])] };

  it("skips an immediate byte-identical repost", () => {
    const { posts, post } = controller();
    const frame = readyFrame("R1", conv, { origin: "daemon", parentRunId: null });
    post(frame);
    post(frame);

    expect(posts).toHaveLength(1);
  });

  it("never skips when a different parent or content is involved", () => {
    const { posts, post } = controller();
    const first = readyFrame("R1", conv, { origin: "daemon", parentRunId: null });
    const otherParent = readyFrame("R1", conv, { origin: "daemon", parentRunId: "P9" });
    const grown: ConversationState = { runs: [run("R1", [item(1), item(2), item(3)])] };
    post(first);
    post(otherParent);
    post(readyFrame("R1", grown, { origin: "daemon", parentRunId: null }));

    expect(posts).toHaveLength(3);
  });

  it("never skips a session reset, and does not carry the key across it", () => {
    const { posts, post } = controller();
    const frame = readyFrame("R1", conv, { origin: "daemon", parentRunId: null });
    post(frame);
    post(frame, { resetSession: true });
    // 复位之后同样的帧必须能发出去：渲染端刚被要求丢掉手里的东西。
    post(frame);

    expect(posts).toHaveLength(3);
  });

  it("never skips when only the run's event cursor advanced", () => {
    const { posts, post } = controller();
    const base = run("R1", [item(1), item(2)]);
    // 流式下最后一行常被就地改写而不是新增：行数不变，动的只有 lastSeq。
    const streamed: RunView = { ...base, lastSeq: base.lastSeq + 1 };
    post(readyFrame("R1", { runs: [base] }, { origin: "daemon", parentRunId: null }));
    post(readyFrame("R1", { runs: [streamed] }, { origin: "daemon", parentRunId: null }));

    expect(posts).toHaveLength(2);
  });

  it("skips a repeated frame that carries pages, until the renderer is reseeded", () => {
    const { posts, post, ctrl } = controller();
    const big: ConversationState = {
      runs: [run("R1", Array.from({ length: 400 }, (_, i) => item(i)))],
    };
    const frame = readyFrame("R1", big, { origin: "daemon", parentRunId: null });
    post(frame);
    post(frame);

    // 分页不由帧内容额外决定：上一帧已经把同样的 pages 发过去了，重复的这帧没有新东西。
    expect(snapshotCount(posts)).toBe(1);

    // 渲染端重载：`init` 会丢掉整份会话，所以去重键也得作废，下一帧必须连 pages 一起重发。
    ctrl.invalidateFrameDedupe();
    post(frame);
    expect(snapshotCount(posts)).toBe(2);
  });

  it("omits items for a run the renderer already holds, and ships the rest", () => {
    const { posts, post } = controller({ lazy: true });
    const first = run("R1", [item(1), item(2)]);
    post(readyFrame("R1", { runs: [first] }, { origin: "daemon", parentRunId: null }));

    const sub = { ...run("R2", [item(9)]), parentRunId: "R1" };
    post(readyFrame("R1", { runs: [first, sub] }, { origin: "daemon", parentRunId: null }));

    const snap = posts.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
    expect(snap.itemsOmitted).toEqual(["R1"]);
    expect(snap.conversation.runs.find((r) => r.runId === "R1")?.items).toHaveLength(0);
    expect(snap.conversation.runs.find((r) => r.runId === "R2")?.items).toHaveLength(1);
  });

  it("never omits a run whose rows grew", () => {
    const { posts, post } = controller();
    post(readyFrame("R1", conv, { origin: "daemon", parentRunId: null }));

    const grown: ConversationState = { runs: [run("R1", [item(1), item(2), item(3)])] };
    post(readyFrame("R1", grown, { origin: "daemon", parentRunId: null }));

    const snap = posts.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
    expect(snap.itemsOmitted).toBeUndefined();
    expect(snap.conversation.runs[0]?.items).toHaveLength(3);
  });

  it("never omits when lazy history is off — there is no way to refill", () => {
    const { posts, post } = controller();
    const first = run("R1", [item(1), item(2)]);
    post(readyFrame("R1", { runs: [first] }, { origin: "daemon", parentRunId: null }));

    const sub = run("R2", [item(9)]);
    post(readyFrame("R1", { runs: [first, sub] }, { origin: "daemon", parentRunId: null }));

    const snap = posts.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
    expect(snap.itemsOmitted).toBeUndefined();
    expect(snap.conversation.runs.find((r) => r.runId === "R1")?.items).toHaveLength(2);
  });

  it("does not count a run the byte budget cleared as already sent", () => {
    const { posts, post } = controller({ lazy: true });
    // 每轮最多带 IPC_SNAPSHOT_MAX_ITEMS_PER_RUN = 200 行，所以 200 × 30 KB ≈ 6 MB，稳稳超过 3 MB 的字节预算；
    // 超限时 fitRunsToByteBudget 会把它清成 items:[] + lastSeq:0。
    const heavy: RunItem = { kind: "reasoning", id: "heavy", text: "x".repeat(30_000), startedAtMs: 1 } as RunItem;
    const big = run("R2", Array.from({ length: 400 }, (_, i) => ({ ...heavy, id: `heavy-${i}` })));
    const lean = run("R1", [item(1)]);
    const newest = (n: number) => ({ ...run("R3", Array.from({ length: n }, (_, i) => item(100 + i))), parentRunId: "R2" });

    post(readyFrame("R1", { runs: [lean, big, newest(1)] }, { origin: "daemon", parentRunId: null }));
    const firstSnap = lastSnapshot(posts);
    // 前提：这一帧里 R2 的行已经被预算清空，根本没发出去。
    expect(firstSnap.conversation.runs.find((r) => r.runId === "R2")).toMatchObject({ items: [], lastSeq: 0 });

    // 第二帧：R3 长了一行（帧不同、不会被去重），R2 的形状与上一帧完全一致。
    post(readyFrame("R1", { runs: [lean, big, newest(2)] }, { origin: "daemon", parentRunId: null }));

    // 没发出去的轮绝不能被记成「渲染端已经有」：一省就是一个 lastSeq 不为 0 的空轮，
    // 既不算待回放也进不了保留分支，deferred 里还会被摘掉 —— 那一轮永久空白。
    const snap = lastSnapshot(posts);
    expect(snap.itemsOmitted ?? []).not.toContain("R2");
  });

  it("never omits on a session reset — the renderer dropped what it had", () => {
    const { posts, post } = controller();
    const frame = readyFrame("R1", conv, { origin: "daemon", parentRunId: null });
    post(frame);
    post(frame, { resetSession: true });

    const snap = posts.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
    expect(snap.itemsOmitted).toBeUndefined();
    expect(snap.conversation.runs[0]?.items).toHaveLength(2);
  });

  it("sends rows again after the renderer is re-seeded", () => {
    const { posts, post, ctrl } = controller();
    const frame = readyFrame("R1", conv, { origin: "daemon", parentRunId: null });
    post(frame);
    ctrl.invalidateFrameDedupe();
    post(frame);

    const snap = posts.at(-1) as { conversation: ConversationState; itemsOmitted?: string[] };
    expect(snap.itemsOmitted).toBeUndefined();
    expect(snap.conversation.runs[0]?.items).toHaveLength(2);
  });
});
