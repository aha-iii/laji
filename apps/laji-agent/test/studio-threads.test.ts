import { describe, expect, it } from "vitest";
import {
  LEGACY_MERGE_WINDOW_MS,
  assignThreadIds,
  groupThreads,
  jobsOfThread,
  latestOf,
  threadOf,
} from "../src/renderer/studio/threads";

interface J {
  id: string;
  threadId?: string;
  createdAt: number;
  prompt?: string;
  status?: string;
  relPath?: string;
}

const at = (min: number): number => 1_700_000_000_000 + min * 60_000;

describe("会话归属", () => {
  it("缺 threadId 的老记录自成一条会话", () => {
    expect(threadOf({ id: "stage-a", createdAt: at(0) })).toBe("stage-a");
    expect(threadOf({ id: "stage-a", createdAt: at(0), threadId: "" })).toBe("stage-a");
  });

  it("显式 threadId 优先", () => {
    expect(threadOf({ id: "stage-b", threadId: "shot:sh-1", createdAt: at(0) })).toBe("shot:sh-1");
  });

  it("按会话取版本，不会把别的会话带进来", () => {
    const jobs: J[] = [
      { id: "b2", threadId: "b", createdAt: at(2) },
      { id: "a1", threadId: "a", createdAt: at(1) },
      { id: "b1", threadId: "b", createdAt: at(0) },
    ];
    expect(jobsOfThread(jobs, "b").map((j) => j.id)).toEqual(["b2", "b1"]);
  });

  it("latestOf 取最新的那条，与传入顺序无关", () => {
    const jobs: J[] = [
      { id: "b1", threadId: "b", createdAt: at(0) },
      { id: "b2", threadId: "b", createdAt: at(5) },
    ];
    expect(latestOf(jobs)?.id).toBe("b2");
  });
});

describe("按会话归组", () => {
  it("同一会话合成一条，版本新的在前", () => {
    const jobs: J[] = [
      { id: "a1", threadId: "a", createdAt: at(0) },
      { id: "a2", threadId: "a", createdAt: at(3) },
    ];
    const threads = groupThreads(jobs);
    expect(threads).toHaveLength(1);
    expect(threads[0]?.id).toBe("a");
    expect(threads[0]?.jobs.map((j) => j.id)).toEqual(["a2", "a1"]);
    expect(threads[0]?.latest.id).toBe("a2");
    expect(threads[0]?.updatedAt).toBe(at(3));
  });

  it("会话按最新一版的时间倒序", () => {
    const jobs: J[] = [
      { id: "a1", threadId: "a", createdAt: at(1) },
      { id: "b1", threadId: "b", createdAt: at(9) },
      { id: "c1", threadId: "c", createdAt: at(5) },
    ];
    expect(groupThreads(jobs).map((t) => t.id)).toEqual(["b", "c", "a"]);
  });

  it("乱序输入也给出同一份结果（刷新不会把顺序换掉）", () => {
    const jobs: J[] = [
      { id: "a2", threadId: "a", createdAt: at(4) },
      { id: "b1", threadId: "b", createdAt: at(2) },
      { id: "a1", threadId: "a", createdAt: at(1) },
    ];
    const shuffled: J[] = [jobs[1]!, jobs[2]!, jobs[0]!];
    expect(groupThreads(shuffled).map((t) => [t.id, t.jobs.map((j) => j.id)])).toEqual(
      groupThreads(jobs).map((t) => [t.id, t.jobs.map((j) => j.id)]),
    );
  });

  it("点开时给有产物那版：最新一版失败不挡成品", () => {
    const jobs: J[] = [
      { id: "v2", threadId: "a", createdAt: at(5), status: "canceled" },
      { id: "v1", threadId: "a", createdAt: at(1), status: "done", relPath: "产物/a.mp4" },
    ];
    const [thread] = groupThreads(jobs);
    expect(thread?.latest.id).toBe("v2");
    expect(thread?.pick.id).toBe("v1");
  });

  it("最新一版有产物就用它，不往回退", () => {
    const jobs: J[] = [
      { id: "v2", threadId: "a", createdAt: at(5), status: "done", relPath: "产物/b.mp4" },
      { id: "v1", threadId: "a", createdAt: at(1), status: "done", relPath: "产物/a.mp4" },
    ];
    expect(groupThreads(jobs)[0]?.pick.id).toBe("v2");
  });

  it("done 但没落盘的（没产物）不算有片", () => {
    const jobs: J[] = [
      { id: "v2", threadId: "a", createdAt: at(5), status: "done" },
      { id: "v1", threadId: "a", createdAt: at(1), status: "done", relPath: "产物/a.mp4" },
    ];
    expect(groupThreads(jobs)[0]?.pick.id).toBe("v1");
  });
});

describe("老数据迁移", () => {
  const key = (j: J): string | null => (j.prompt === undefined ? null : j.prompt);

  it("已经有 threadId 的原样保留，不按内容重算", () => {
    const jobs: J[] = [
      { id: "a1", threadId: "keep", createdAt: at(0), prompt: "同一句" },
      { id: "a2", threadId: "keep", createdAt: at(1), prompt: "同一句" },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.threadId)).toEqual(["keep", "keep"]);
  });

  it("同内容、时间窗内连着跑的两条并成一条会话", () => {
    const jobs: J[] = [
      { id: "a1", createdAt: at(0), prompt: "同一句" },
      { id: "a2", createdAt: at(3), prompt: "同一句" },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.threadId)).toEqual(["a1", "a1"]);
  });

  it("超出时间窗的不并：宁可留两条，也不把两周前的作品并进来", () => {
    const jobs: J[] = [
      { id: "a1", createdAt: at(0), prompt: "同一句" },
      { id: "a2", createdAt: at(0) + LEGACY_MERGE_WINDOW_MS + 1, prompt: "同一句" },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.threadId)).toEqual(["a1", "a2"]);
  });

  it("内容不同的不并", () => {
    const jobs: J[] = [
      { id: "a1", createdAt: at(0), prompt: "胖虎在雨中奔跑" },
      { id: "a2", createdAt: at(1), prompt: "胖虎在雪里奔跑" },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.threadId)).toEqual(["a1", "a2"]);
  });

  it("拿不到判定键的各自成条", () => {
    const jobs: J[] = [
      { id: "a1", createdAt: at(0) },
      { id: "a2", createdAt: at(1) },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.threadId)).toEqual(["a1", "a2"]);
  });

  it("幂等：迁移过的数据再迁一次不变", () => {
    const jobs: J[] = [
      { id: "a2", createdAt: at(3), prompt: "同一句" },
      { id: "a1", createdAt: at(0), prompt: "同一句" },
    ];
    const once = assignThreadIds(jobs, key);
    const twice = assignThreadIds(once, key);
    expect(twice).toEqual(once);
  });

  it("不改动入参", () => {
    const jobs: J[] = [{ id: "a1", createdAt: at(0), prompt: "同一句" }];
    assignThreadIds(jobs, key);
    expect(jobs[0]).not.toHaveProperty("threadId");
  });

  it("输出保持入参顺序（侧栏新的在前，不能被迁移弄反）", () => {
    const jobs: J[] = [
      { id: "a2", createdAt: at(3), prompt: "同一句" },
      { id: "a1", createdAt: at(0), prompt: "同一句" },
    ];
    expect(assignThreadIds(jobs, key).map((j) => j.id)).toEqual(["a2", "a1"]);
  });
});
