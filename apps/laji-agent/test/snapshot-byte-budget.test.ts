// 快照帧的字节预算。条数上限挡不住体积：一轮 200 行工具输出就是几 MB，实测（main.log）帧长到
// 5–20 MB，4 MiB 的告警线每次都响，序列化与解析全压在首屏上。这些用例钉住「保留最新几轮、超出的
// 轮次交回未读」的形状，以及被挤掉的轮次必须能被重新登记为延迟轮次——否则渲染端永远不会去补。

import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";

import {
  buildSnapshotWithPages,
  IPC_SNAPSHOT_WARN_BYTES,
  snapshotPayloadBytes,
} from "../src/main/session-projection";
import { TimelineCacheStore } from "../src/main/timeline/timeline-cache";
import { TimelineController } from "../src/main/timeline/timeline-controller";
import { workspaceKey } from "../src/shared/run-list";

type RunRow = ConversationState["runs"][number];

const MB = 1024 * 1024;
const ROOT = "aaaaaaaa-0000-4000-8000-000000000001";
const MID = "bbbbbbbb-0000-4000-8000-000000000002";
const NEW = "cccccccc-0000-4000-8000-000000000003";
const WS = "d:/workspace/one/proj";
const DEFAULTS = { mode: "auto" as const, modelId: null };

function row(
  runId: string,
  next: { rows?: number; bytesPerRow?: number; status?: string; parentRunId?: string | null } = {},
): RunRow {
  const count = next.rows ?? 0;
  const bytes = next.bytesPerRow ?? 1024;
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
    status: next.status ?? "completed",
    items: Array.from({ length: count }, (_, i) => ({
      kind: "assistant",
      id: `${runId}-${i}`,
      text: "x".repeat(bytes),
    })),
    lastSeq: count,
  } as unknown as RunRow;
}

const scope = (...rows: RunRow[]): ConversationState => ({ runs: rows });

describe("buildSnapshotWithPages 字节预算", () => {
  it("预算内的会话原样发出", () => {
    const built = buildSnapshotWithPages(scope(row("a", { rows: 2 }), row("b", { rows: 2 })), 200);

    expect(built.droppedRunIds).toEqual([]);
    expect(built.conversation.runs.map((r) => r.items.length)).toEqual([2, 2]);
  });

  it("超预算时保留最新轮，更旧的轮次清空行 + 水位归零", () => {
    const conversation = scope(
      row("old", { rows: 1, bytesPerRow: 3 * MB }),
      row("new", { rows: 1, bytesPerRow: 3 * MB }),
    );
    // 改前：整份会话进一条 IPC 消息（≈6 MB），必然越线。
    expect(snapshotPayloadBytes(conversation)).toBeGreaterThan(IPC_SNAPSHOT_WARN_BYTES);

    const built = buildSnapshotWithPages(conversation, 200);

    expect(built.droppedRunIds).toEqual(["old"]);
    expect(built.conversation.runs[1]?.items).toHaveLength(1);
    expect(built.conversation.runs[0]?.items).toHaveLength(0);
    expect(built.conversation.runs[0]?.lastSeq).toBe(0);
    // 挤掉旧轮后的目标不是「刚好 ≤ 预算」，而是**不再越过告警线**（最新一轮可能自己就贴着预算）。
    expect(snapshotPayloadBytes(built.conversation)).toBeLessThan(IPC_SNAPSHOT_WARN_BYTES);
  });

  it("单独一轮超预算时照样发出：日志里的 warn 是它的诚实信号", () => {
    const built = buildSnapshotWithPages(scope(row("only", { rows: 2, bytesPerRow: 3 * MB })), 200);

    expect(built.droppedRunIds).toEqual([]);
    expect(snapshotPayloadBytes(built.conversation)).toBeGreaterThan(IPC_SNAPSHOT_WARN_BYTES);
  });

  it("还在跑的轮次不因预算被清空", () => {
    const built = buildSnapshotWithPages(
      scope(
        row("live", { rows: 1, bytesPerRow: 3 * MB, status: "executing" }),
        row("new", { rows: 1, bytesPerRow: 3 * MB }),
      ),
      200,
    );

    expect(built.conversation.runs[0]?.items).toHaveLength(1);
    expect(built.droppedRunIds).toEqual([]);
  });

  it("跑着的那轮吃掉整个预算时，它上方最新的已结束轮仍保留（历史不整块消失）", () => {
    // 复现「打开运行中会话 → 只显示思考/explore，历史整块空白」：
    // live 轮自己就 4 MB，被第一条护栏无条件保住并吃光预算；改前第二条语句会把 done 一起清掉，
    // 于是帧里只剩 live 一轮（`withItems=1`，main.log 实测）。加上第二条护栏后 done 必须留下。
    const built = buildSnapshotWithPages(
      scope(
        row("old", { rows: 1, bytesPerRow: 1 * MB }),
        row("done", { rows: 1, bytesPerRow: 2 * MB }),
        row("live", { rows: 1, bytesPerRow: 4 * MB, status: "executing" }),
      ),
      200,
    );

    expect(built.conversation.runs.map((r) => r.items.length)).toEqual([0, 1, 1]);
    expect(built.droppedRunIds).toEqual(["old"]);
  });

  it("被挤掉的轮次不会留下时间线分页", () => {
    const built = buildSnapshotWithPages(
      scope(row("old", { rows: 300, bytesPerRow: 200 * 1024 }), row("new", { rows: 1 })),
      200,
    );

    expect(built.droppedRunIds).toEqual(["old"]);
    expect(built.pages).toEqual([]);
  });
});

describe("TimelineController 帧预算接线", () => {
  it("缓存首屏帧被压进预算，被挤掉的轮次经回调上报（最旧在前）", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "nerve-frame-budget-"));
    try {
      const store = new TimelineCacheStore(dir);
      await store.write(workspaceKey(WS), ROOT, {
        runs: [
          row(ROOT, { rows: 1, bytesPerRow: 2.5 * MB }),
          row(MID, { rows: 1, bytesPerRow: 2.5 * MB, parentRunId: ROOT }),
          row(NEW, { rows: 1, bytesPerRow: 2.5 * MB, parentRunId: MID }),
        ],
      });

      const posted: HostToWebview[] = [];
      const dropped: Array<{ root: string | null; ids: readonly string[] }> = [];
      const client = {
        listRuns: async () => [ROOT, MID, NEW].map((id, i) => ({
          run_id: id,
          workspace_root: WS,
          status: "RUN_STATUS_COMPLETED",
          created_at_ms: 1 + i,
          user_prompt: `turn ${id.slice(0, 4)}`,
          parent_run_id: i === 0 ? "" : [ROOT, MID][i - 1],
        })),
        getRun: async () => null,
      } as never;
      const controller = new TimelineController({
        host: { post: (msg) => posted.push(msg) },
        log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
        ensureClient: async () => client,
        defaults: () => DEFAULTS,
        cache: store,
        lazyHistory: () => true,
        onFrameRunsDropped: (root, ids) => dropped.push({ root, ids }),
      });

      await controller.activate(ROOT, WS);

      const snapshots = posted.filter(
        (m): m is Extract<HostToWebview, { type: "snapshot" }> => m.type === "snapshot",
      );
      expect(snapshots.length).toBeGreaterThan(0);
      for (const m of snapshots) {
        expect(snapshotPayloadBytes(m.conversation)).toBeLessThan(IPC_SNAPSHOT_WARN_BYTES);
      }
      const painted = snapshots.find((m) => m.conversation.runs.some((r) => r.items.length > 0));
      expect(painted?.conversation.runs.map((r) => r.items.length)).toEqual([0, 0, 1]);
      expect(dropped.length).toBeGreaterThan(0);
      for (const hit of dropped) expect(hit).toEqual({ root: ROOT, ids: [ROOT, MID] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
