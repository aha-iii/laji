// 「造梦AI」工作室皮肤自己的模型清单。
//
// 与主 agent 完全分开：条目只存在 `userData/Studio/<specId>/models.json`，不进
// `settings.json`；profile 名带 `zuomeng-` 前缀（与桌宠的 `pet-` 同理），所以主 agent 的
// 模型选择器不会列出它们。key 也走独立的 secret 槽（槽名 = profile 名）。
//
// 这里只放纯数据与纯函数：读写文件的在 `main/studio-models-file.ts`，渲染层也 import 这个文件。

import { STUDIO_PROFILE_PREFIX } from "@laji/client-core/shared/models";
import type { UserModelEntry } from "./user-models";

/** 工作室 profile 名前缀；主 agent 的 picker 依靠它跳过这些条目。 */
export { STUDIO_PROFILE_PREFIX };

/** 每个工作室一份配置文件，与 `studio:space` 的工作目录同级。 */
export const STUDIO_MODELS_FILE_NAME = "models.json";

export interface StudioModelConfig {
  models: UserModelEntry[];
  /** `models[].id`；空串 = 没选，会话沿用主 agent 的默认模型。 */
  selected: string;
}

export const EMPTY_STUDIO_MODELS: StudioModelConfig = { models: [], selected: "" };

export function isStudioProfileName(name: string): boolean {
  return name.trim().startsWith(STUDIO_PROFILE_PREFIX);
}

/** 新条目的 profile 名（也是 daemon 侧 `[[model.profiles]].name` 与 secret 槽名）。 */
export function newStudioModelId(specId: string): string {
  const safe = specId.replace(/[^A-Za-z0-9_-]/g, "") || "studio";
  const salt = Math.random().toString(36).slice(2, 8);
  return `${STUDIO_PROFILE_PREFIX}${safe}-${salt}`;
}

/** 配置里的条目收敛成合法形状：未知/重复/缺模块 id 的一律丢掉，选中项必须存在。 */
export function normalizeStudioModels(raw: unknown): StudioModelConfig {
  const src = (raw ?? {}) as { models?: unknown; selected?: unknown };
  const list = Array.isArray(src.models) ? src.models : [];
  const models: UserModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const e = item as Partial<UserModelEntry> | null;
    if (!e || typeof e.id !== "string" || e.id.trim() === "") continue;
    if (typeof e.presetId !== "string" || e.presetId.trim() === "") continue;
    if (typeof e.modelId !== "string" || e.modelId.trim() === "") continue;
    if (!e.id.startsWith(STUDIO_PROFILE_PREFIX) || seen.has(e.id)) continue;
    seen.add(e.id);
    models.push({
      id: e.id,
      presetId: e.presetId,
      modelId: e.modelId.trim(),
      baseUrl: typeof e.baseUrl === "string" ? e.baseUrl.trim() : "",
      enabled: e.enabled !== false,
      ...(typeof e.name === "string" && e.name.trim() !== "" ? { name: e.name.trim() } : {}),
    } as UserModelEntry);
  }
  const selected = typeof src.selected === "string" ? src.selected : "";
  return { models, selected: models.some((m) => m.id === selected) ? selected : "" };
}
