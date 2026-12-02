/**
 * 宠物形象的全局选择。
 *
 * 存 localStorage 而不是 settings：桌宠窗是独立 BrowserWindow，和主窗同源，
 * 靠 localStorage + storage 事件就能跨窗同步，不必为此新增一条 IPC 通道。
 * 本窗改动自己收不到 storage 事件，所以额外发一个 CustomEvent 补齐。
 */
import { PET_ART_IDS } from "./pet-art";

export const PET_ART_KEY = "laji.petArt";
export const PET_ART_EVENT = "laji:pet-art";

/* 大肥鱼「原版」形象：canvas 逐帧绘制，不走 DOM 背景图图集。 */
const WHALE_ART = "whale";
/* 旧形象退役：motion/fatfish 的素材来自未声明许可的上游，统一切到 whale。 */
const RETIRED_ART: Record<string, string> = { motion: WHALE_ART, fatfish: WHALE_ART };

/** 当前选中的形象；没选过或值已失效时返回 null，调用方保持自己的默认。 */
export function readPetArt(): string | null {
  try {
    const raw = localStorage.getItem(PET_ART_KEY);
    if (!raw) return null;
    const id = RETIRED_ART[raw] ?? raw;
    if (!PET_ART_IDS.includes(id)) return null;
    if (id !== raw) {
      try {
        localStorage.setItem(PET_ART_KEY, id);
      } catch {
        /* 迁移写失败不影响本次读取 */
      }
    }
    return id;
  } catch {
    return null;
  }
}

export function writePetArt(id: string): void {
  if (!PET_ART_IDS.includes(id)) return;
  try {
    localStorage.setItem(PET_ART_KEY, id);
  } catch {
    /* 写不进去就当没设置过，不阻断切换 */
  }
  window.dispatchEvent(new CustomEvent(PET_ART_EVENT, { detail: id }));
}
