// 「造梦AI」模型的磁盘侧：每个工作室一份 `models.json`，与 `studio:space` 目录同级。
//
// 这里不碰 `settings.json` —— 主 agent 的模型清单与选中项与本文件无关；反过来，
// 主进程写 daemon `config.toml` 的 profile 段时会把这些条目并进去（见 `index.ts`
// 的 `syncModelConfig`），靠 `zuomeng-` 前缀与主 agent 的条目区分。

import * as fs from "node:fs";
import * as path from "node:path";

import {
  EMPTY_STUDIO_MODELS,
  STUDIO_MODELS_FILE_NAME,
  normalizeStudioModels,
  type StudioModelConfig,
} from "../shared/studio-models";
import { STUDIO_SPACE_DIR_NAME } from "../shared/user-data-layout";
import type { UserModelEntry } from "../shared/user-models";

function safeSpecId(specId: string): string {
  return specId.replace(/[^A-Za-z0-9_-]/g, "") || "space";
}

export function studioSpaceDir(userDataDir: string, specId: string): string {
  return path.join(userDataDir, STUDIO_SPACE_DIR_NAME, safeSpecId(specId));
}

export function studioModelsFile(userDataDir: string, specId: string): string {
  return path.join(studioSpaceDir(userDataDir, specId), STUDIO_MODELS_FILE_NAME);
}

export function readStudioModels(userDataDir: string, specId: string): StudioModelConfig {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(studioModelsFile(userDataDir, specId), "utf8"));
    return normalizeStudioModels(raw);
  } catch {
    return EMPTY_STUDIO_MODELS;
  }
}

export function writeStudioModels(
  userDataDir: string,
  specId: string,
  config: StudioModelConfig,
): StudioModelConfig {
  const next = normalizeStudioModels(config);
  const file = studioModelsFile(userDataDir, specId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

/** 所有工作室的条目，供 daemon profile 段合并写入。 */
export function readAllStudioModels(userDataDir: string): UserModelEntry[] {
  const root = path.join(userDataDir, STUDIO_SPACE_DIR_NAME);
  let dirs: string[];
  try {
    dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out: UserModelEntry[] = [];
  for (const dir of dirs) out.push(...readStudioModels(userDataDir, dir).models);
  return out;
}
