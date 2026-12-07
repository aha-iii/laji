/**
 * 人物表跟着项目走。
 *
 * 导入剧本那一刻把 `## 人物` 那一节抄一份存下来：切集之后每集正文里已经没有这段了，
 * 但建角色卡、给空卡补人设都要它。存在本地的理由和资产卡一样——重开应用还得在。
 */
import type { CastSheetEntry } from "./scriptOps";

const keyOf = (projectId: string) => `laji:v8:cast-sheet:${projectId}`;

export function readCastSheet(projectId: string): CastSheetEntry[] {
  try {
    const raw = localStorage.getItem(keyOf(projectId));
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is CastSheetEntry => {
      if (typeof e !== "object" || e === null) return false;
      const one = e as Partial<CastSheetEntry>;
      return typeof one.name === "string" && typeof one.desc === "string";
    });
  } catch {
    return [];
  }
}

export function saveCastSheet(projectId: string, entries: readonly CastSheetEntry[]): void {
  if (entries.length === 0) return;
  try {
    localStorage.setItem(keyOf(projectId), JSON.stringify(entries));
  } catch {
    // 存不下就算了：建卡那边拿不到就退回空人设，不会挡住建卡。
  }
}

/** 名字 → 人设：建卡和补卡都按名字对。 */
export function castDescOf(projectId: string): Map<string, string> {
  return new Map(readCastSheet(projectId).map((e) => [e.name, e.desc]));
}
