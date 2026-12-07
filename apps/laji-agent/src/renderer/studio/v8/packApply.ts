import type { StudioProjectPackResult } from "../../../shared/desktop-messages";

import type { AssetBoard, AssetCard, AssetLook, AssetVoice } from "./StudioV8Panes";

const EMPTY_BOARD: AssetBoard = { role: [], scene: [], prop: [] };

const assetsKeyOf = (projectId: string) => `laji:v8:assets:${projectId}`;
const globalKeyOf = (projectId: string) => `laji:v8:global:${projectId}`;

/** 卡片存进 localStorage：一次导入之后，切步骤、刷界面都还在。 */
function readBoard(projectId: string): AssetBoard {
  try {
    const raw = localStorage.getItem(assetsKeyOf(projectId));
    if (raw === null) return EMPTY_BOARD;
    const parsed = JSON.parse(raw) as Partial<AssetBoard>;
    return {
      role: Array.isArray(parsed.role) ? parsed.role : [],
      scene: Array.isArray(parsed.scene) ? parsed.scene : [],
      prop: Array.isArray(parsed.prop) ? parsed.prop : [],
    };
  } catch {
    return EMPTY_BOARD;
  }
}

/**
 * 项目包 → 资产板。
 *
 * 同名卡按卡名合并，只补空位：用户手写过的人设、亲手挑的定妆照不会被一个包顶掉。
 * 统计在返回值里给界面报数。
 */
export function mergeBoard(
  prev: AssetBoard,
  res: StudioProjectPackResult,
  stamp: string,
): { board: AssetBoard; made: number; merged: number } {
  let made = 0;
  let merged = 0;
  /** 包里的台词录音 → 卡片声线；没有录音就不写，别把用户选过的声线冲掉。 */
  const voiceOf = (item: StudioProjectPackResult["roles"][number]): AssetVoice | undefined =>
    item.voice === null || item.voice === undefined ? undefined : { rel: item.voice.rel, name: item.voice.name, secs: 0 };
  const fold = (cards: AssetCard[], incoming: StudioProjectPackResult["roles"]): AssetCard[] => {
    const next = [...cards];
    for (const item of incoming) {
      const looks: AssetLook[] = item.looks.map((l, k) => ({
        id: `l${stamp}${made}${merged}${k}`,
        rel: l.rel,
        name: l.name,
        eps: "",
      }));
      const at = next.findIndex((c) => c.name.trim() === item.name);
      if (at < 0) {
        next.push({
          id: `a${stamp}${made}${merged}`,
          name: item.name,
          rel: item.portrait ?? "",
          desc: item.desc,
          looks,
          voice: voiceOf(item),
        });
        made += 1;
        continue;
      }
      const hit = next[at]!;
      merged += 1;
      next[at] = {
        ...hit,
        rel: hit.rel === "" ? (item.portrait ?? "") : hit.rel,
        desc: hit.desc.trim() === "" ? item.desc : hit.desc,
        looks: [...(hit.looks ?? []), ...looks],
        voice: hit.voice ?? voiceOf(item),
      };
    }
    return next;
  };
  return {
    board: {
      role: fold(prev.role, res.roles),
      scene: fold(prev.scene, res.scenes),
      prop: fold(prev.prop, res.props),
    },
    made,
    merged,
  };
}

/**
 * 把包直接写进这个项目在 localStorage 里的槽位，并通知工作台重读。
 *
 * 输入卡那边（会话页）拿不到工作台的 React 状态，能对齐的只有存储：
 * 写完广播一次，挂着的资产屏会自己重新读。
 */
export function applyPackToProject(
  projectId: string,
  res: StudioProjectPackResult,
): { made: number; merged: number; error?: string } {
  const stamp = Date.now().toString(36);
  const { board, made, merged } = mergeBoard(readBoard(projectId), res, stamp);
  try {
    localStorage.setItem(assetsKeyOf(projectId), JSON.stringify(board));
    if (res.style !== "" || res.negative !== "") {
      const raw = localStorage.getItem(globalKeyOf(projectId));
      const cur = raw === null ? { prompt: "", negative: "" } : (JSON.parse(raw) as { prompt?: string; negative?: string });
      const prompt = String(cur.prompt ?? "");
      const negative = String(cur.negative ?? "");
      localStorage.setItem(
        globalKeyOf(projectId),
        JSON.stringify({
          prompt: prompt.trim() === "" ? res.style : prompt,
          negative: negative.trim() === "" ? res.negative : negative,
        }),
      );
    }
  } catch (e) {
    /* 存不下就把原因报上去：咽掉的话界面只会表现成「导入完还是空的」。 */
    return { made, merged, error: e instanceof Error ? e.message : String(e) };
  }
  window.dispatchEvent(new CustomEvent("laji:v8:pack", { detail: projectId }));
  return { made, merged };
}
