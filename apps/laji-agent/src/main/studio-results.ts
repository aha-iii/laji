import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 一单生成的结局账本。
 *
 * 为什么要落盘：生成是主进程在跑，产物也是主进程写的。渲染进程一刷新（切皮肤、
 * 热更、重开窗口）就收不到这次 IPC 的返回值，界面只能把记录标成「中断 / 没有产物」，
 * 而磁盘上其实躺着成片。这里留一份 jobId → 结果，重进对话时按它把成片认回来。
 */
export type StudioResultRecord = {
  jobId: string;
  ok: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  /** 成片真实秒数：请求 13 秒被显存砍成 3 秒时，重建出来的界面也得说实话。 */
  actualSecs?: number;
  note?: string;
  error?: string;
  canceled?: boolean;
  at: number;
};

/** 只留最近这么多条：这是给「刚刷完窗口那几单」兜底用的，不是数据仓库。 */
const KEEP = 120;

function fileOf(workspace: string): string {
  return path.join(workspace, ".laji", "studio-results.json");
}

function toRecord(v: unknown): StudioResultRecord | undefined {
  if (v === null || typeof v !== "object") return undefined;
  const r = v as Partial<StudioResultRecord>;
  if (typeof r.jobId !== "string" || r.jobId === "") return undefined;
  return {
    jobId: r.jobId,
    ok: r.ok === true,
    ...(typeof r.relPath === "string" && r.relPath !== "" ? { relPath: r.relPath } : {}),
    ...(typeof r.bytes === "number" && Number.isFinite(r.bytes) ? { bytes: r.bytes } : {}),
    ...(typeof r.elapsedMs === "number" && Number.isFinite(r.elapsedMs) ? { elapsedMs: r.elapsedMs } : {}),
    ...(typeof r.actualSecs === "number" && Number.isFinite(r.actualSecs) ? { actualSecs: r.actualSecs } : {}),
    ...(typeof r.note === "string" && r.note !== "" ? { note: r.note } : {}),
    ...(typeof r.error === "string" && r.error !== "" ? { error: r.error } : {}),
    ...(r.canceled === true ? { canceled: true } : {}),
    at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : 0,
  };
}

export async function readStudioResults(workspace: string): Promise<StudioResultRecord[]> {
  const raw = await readFile(fileOf(workspace), "utf8").catch(() => "");
  if (raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const items = Array.isArray(parsed) ? parsed : [];
    return items.map(toRecord).filter((r): r is StudioResultRecord => r !== undefined);
  } catch {
    // 账本坏了就当没有：认不回来最多是重新跑一版，不该把界面卡住。
    return [];
  }
}

/** 写队列串起来，避免同一时刻两单互相当做「整份文件」覆盖掉对方。 */
let chain: Promise<void> = Promise.resolve();

export function recordStudioResult(
  workspace: string,
  rec: Omit<StudioResultRecord, "at">,
): Promise<void> {
  const file = fileOf(workspace);
  chain = chain
    .then(async () => {
      const all = await readStudioResults(workspace);
      const next = [{ ...rec, at: Date.now() }, ...all.filter((r) => r.jobId !== rec.jobId)].slice(0, KEEP);
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, file);
    })
    .catch(() => undefined);
  return chain;
}