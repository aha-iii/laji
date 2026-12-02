// Composer 里的「已添加厂商」全量模型：设置里只存厂商 + 推荐集，其余模型等用户真正选中时
// 才写 profile。1614 个模型全写会把 config.toml 铺到几千行（OpenRouter 一家 396 条）。

import { PROFILE_MODEL_ID_PREFIX, profileModelId, type ModelOption } from "@laji/client-core/shared/model";
import { inferModelVendor } from "@laji/client-core/shared/model-vendor";
import { providerPreset } from "../shared/providers";
import {
  entryAccountId,
  newUserModelFromPreset,
  providerKeyId,
  type UserModelEntry,
} from "../shared/user-models";
import { CATALOG_MODELS } from "./shared/model-catalog";

interface CatalogHit {
  presetId: string;
  modelId: string;
  name: string;
}

/** profile id → 目录条目，用于「选中未物化的模型」时反查它是哪家厂商的哪个模型。 */
const BY_PROFILE_ID: ReadonlyMap<string, CatalogHit> = (() => {
  const map = new Map<string, CatalogHit>();
  for (const [presetId, rows] of Object.entries(CATALOG_MODELS)) {
    for (const row of rows) {
      const id = newUserModelFromPreset(presetId, row.id).id;
      if (!map.has(id)) map.set(id, { presetId, modelId: row.id, name: row.name });
    }
  }
  return map;
})();

export function catalogModelForProfile(profileId: string): CatalogHit | null {
  return BY_PROFILE_ID.get(profileId) ?? null;
}

/**
 * 把已添加厂商的目录模型补进 Composer 选项，已有 profile 的跳过（它们来自 settings，
 * 名字与开关都以用户那份为准）。多个自定义网关各自独立，不参与补齐。
 */
export function withCatalogModels(
  options: readonly ModelOption[],
  entries: readonly UserModelEntry[],
): ModelOption[] {
  // 只给每个厂商的「第一个账号」补全量目录模型：第二、第三个账号的 profile id 带后缀，
  // 补进来会和第一账号抢同一个模型 id。用户想用新账号的某个模型，从设置里加即可。
  const firstAccountPresets = new Set(
    entries.filter((e) => entryAccountId(e) === providerKeyId(e.presetId)).map((e) => e.presetId),
  );
  const presetIds = firstAccountPresets;
  if (presetIds.size === 0) return [...options];
  const seen = new Set(entries.map((e) => e.id));
  const extra: ModelOption[] = [];
  for (const presetId of presetIds) {
    if (presetId === "" || presetId === "custom") continue;
    const rows = CATALOG_MODELS[presetId];
    if (!rows) continue;
    const preset = providerPreset(presetId);
    for (const row of rows) {
      const name = newUserModelFromPreset(presetId, row.id).id;
      if (seen.has(name)) continue;
      seen.add(name);
      extra.push({
        id: profileModelId(name),
        label: row.name || row.id,
        provider: "",
        modelId: row.id,
        baseUrl: preset.baseUrl,
        pickerSource: "builtin",
        vendorId: inferModelVendor({ presetId, modelId: row.id, label: row.name }),
        vendorLabel: preset.label,
        supportsReasoning: row.reasoning,
      });
    }
  }
  return extra.length === 0 ? [...options] : [...options, ...extra];
}

export { PROFILE_MODEL_ID_PREFIX };
